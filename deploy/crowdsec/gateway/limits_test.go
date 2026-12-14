package main

import (
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const qaIP = "192.0.2.31"

func TestRouteLimits(t *testing.T) {
	now := time.Unix(10000, 0)
	for _, tc := range []struct{ method, target, category string }{
		{"GET", "/catalog/home/item/?_rsc=test", "catalog"},
		{"GET", "/catalog/?q=decor", "search"},
		{"GET", "/search/", "search"},
		{"GET", "/api/catalog/suggestions/?q=demo", "search"},
		{"POST", "/login/", "auth"},
		{"POST", "/register/", "auth"},
		{"POST", "/forgot-password/", "auth"},
		{"GET", "/admin-login-confirm/", "auth"},
		{"POST", "/cart/", "cart"},
		{"POST", "/checkout/", "cart"},
		{"GET", "/checkout/success/test/", "cart"},
		{"GET", "/api/monitoring/", "api"},
		{"GET", "/api/admin/backups/", "api"},
		{"POST", "/api/page-views/", "api"},
		{"GET", "/", "dynamic"},
		{"GET", "/admin/", "dynamic"},
		{"GET", "/api/maps/tiles/12/123/456/", "maps"},
		{"GET", "/api/delivery/ozon/points/", "pickup"},
		{"GET", "/api/delivery/fivepost/points/", "pickup"},
		{"GET", "/_next/image?url=test", "images"},
		{"HEAD", "/api/review-images/test", "images"},
		{"GET", "/uploads/products/sample.webp", "images"},
		{"GET", "/_next/static/chunks/test.js", "static"},
		{"GET", "/favicon.ico", "static"},
		{"POST", "/_next/static/chunks/test.js", "dynamic"},
	} {
		t.Run(tc.method+" "+tc.target, func(t *testing.T) {
			l := newLimiter()
			r := httptest.NewRequest(tc.method, tc.target, nil)
			rule := routeLimits[routeForLimit(r)]
			if rule.name != tc.category || rule.burst <= 0 || rule.interval <= 0 {
				t.Fatalf("unexpected rule %+v", rule)
			}
			for range rule.burst {
				if category, retry := l.check(r, qaIP, now); category != tc.category || retry != 0 {
					t.Fatal("burst rejected")
				}
			}
			for range 10 {
				if category, retry := l.check(r, qaIP, now); category != tc.category || retry != retrySeconds(rule.interval) {
					t.Fatal("unexpected burst limit")
				}
			}
			if _, retry := l.check(r, qaIP, now.Add(rule.interval-time.Nanosecond)); retry != 1 {
				t.Fatal("fractional Retry-After not rounded up")
			}
			if _, retry := l.check(r, qaIP, now.Add(rule.interval)); retry != 0 {
				t.Fatal("token did not regenerate")
			}
			if _, retry := l.check(r, qaIP, now.Add(rule.interval)); retry <= 0 {
				t.Fatal("more than one token regenerated")
			}
		})
	}
}

func TestBucketIsolation(t *testing.T) {
	l := newLimiter()
	now := time.Unix(10000, 0)
	tiles := httptest.NewRequest("GET", "/api/maps/tiles/12/123/456/", nil)
	for range 250 {
		l.check(tiles, qaIP, now)
	}
	other := httptest.NewRequest("GET", "/api/maps/tiles/12/123/457/?version=2", nil)
	if category, retry := l.check(other, qaIP, now); category != "maps" || retry == 0 {
		t.Fatal("different paths should use the same maps bucket")
	}
	if _, retry := l.check(tiles, "2001:db8::1", now); retry != 0 {
		t.Fatal("buckets shared by different IPs")
	}
	if _, retry := l.check(httptest.NewRequest("POST", "/checkout/", nil), qaIP, now); retry != 0 {
		t.Fatal("map navigation blocked checkout")
	}
	if len(l.scans.byIP) != 0 {
		t.Fatal("normal rate limiting created a scanner record")
	}
}

func TestScannerWindowsAndExemptions(t *testing.T) {
	l := newLimiter()
	now := time.Unix(10000, 0)
	for range 50 {
		if l.signal(qaIP, "404", now) {
			t.Fatal("ordinary misses treated as scanner events")
		}
	}
	if len(l.scans.byIP) != 0 {
		t.Fatal("unknown event created a record")
	}
	for range 5 {
		if l.signal(qaIP, "sensitive", now) {
			t.Fatal("early ban")
		}
	}
	if !l.signal(qaIP, "foreign", now) {
		t.Fatal("expected mixed-class ban")
	}
	for _, tc := range []struct{ method, target string }{
		{"GET", "/api/health"}, {"HEAD", "/api/health/"},
		{"POST", "/api/payments/yookassa/"}, {"POST", "/api/payments/tochka"},
		{"POST", "/api/fiscal/cloudkassir/"},
		{"GET", "/api/auth/social/vk/callback/?code=test"},
	} {
		if category, retry := l.check(httptest.NewRequest(tc.method, tc.target, nil), qaIP, now); category != "" || retry != 0 {
			t.Fatal("protected callback or health check blocked")
		}
	}
	for _, target := range []string{"/", "/api/health/other", "/api/payments/tochka/"} {
		if category, retry := l.check(httptest.NewRequest("GET", target, nil), qaIP, now); category != "scanner" || retry != 600 {
			t.Fatal("expected 10 minute ban outside exact exemptions")
		}
	}
	r := httptest.NewRequest("GET", "/", nil)
	if _, retry := l.check(r, "192.0.2.33", now); retry != 0 {
		t.Fatal("another user blocked")
	}
	if l.signal(qaIP, "foreign", now.Add(scanBan-time.Second)) {
		t.Fatal("duplicate ban")
	}
	if _, retry := l.check(r, qaIP, now.Add(scanBan-time.Millisecond)); retry != 1 {
		t.Fatal("incorrect ban expiry")
	}
	if _, retry := l.check(r, qaIP, now.Add(scanBan)); retry != 0 {
		t.Fatal("ban unexpectedly extended")
	}
}

func TestRepeatedSignalsAndWindowExpiry(t *testing.T) {
	l := newLimiter()
	now := time.Unix(10000, 0)
	for range 11 {
		if l.signal(qaIP, "foreign", now) {
			t.Fatal("early single-class ban")
		}
	}
	now = now.Add(time.Minute)
	if l.signal(qaIP, "sensitive", now) {
		t.Fatal("expired signals counted")
	}
	for i := 1; i < 12; i++ {
		if l.signal(qaIP, "sensitive", now.Add(time.Duration(i)*time.Second)) != (i == 11) {
			t.Fatal("incorrect repeated-signal threshold")
		}
	}
}

func TestLimitCapacityAndExpiry(t *testing.T) {
	l := newLimiter()
	l.rates.capacity, l.scans.capacity = 2, 2
	now := time.Unix(10000, 0)
	r := httptest.NewRequest("GET", "/catalog/", nil)
	for _, ip := range []string{qaIP, "192.0.2.32", qaIP, "192.0.2.33"} {
		l.check(r, ip, now)
		l.signal(ip, "sensitive", now)
	}
	if len(l.rates.byIP) != 2 || len(l.scans.byIP) != 2 || l.rates.recent.Len() != 2 || l.scans.recent.Len() != 2 ||
		l.rates.byIP["192.0.2.32"] != nil || l.scans.byIP["192.0.2.32"] != nil {
		t.Fatal("expected LRU eviction from both tables")
	}
	l.check(r, qaIP, now.Add(sourceIdle))
	if len(l.rates.byIP) != 1 || len(l.scans.byIP) != 0 {
		t.Fatal("idle sources retained")
	}
}

func TestConcurrentLimits(t *testing.T) {
	l := newLimiter()
	now := time.Unix(10000, 0)
	r := httptest.NewRequest("POST", "/login/", nil)
	var accepted, bans atomic.Int32
	var wg sync.WaitGroup
	for range 100 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, retry := l.check(r, qaIP, now); retry == 0 {
				accepted.Add(1)
			}
			if l.signal("192.0.2.35", "sensitive", now) {
				bans.Add(1)
			}
		}()
	}
	wg.Wait()
	if accepted.Load() != 12 || bans.Load() != 1 {
		t.Fatalf("accepted=%d bans=%d", accepted.Load(), bans.Load())
	}
}
