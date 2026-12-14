package main

import (
	"container/list"
	"net/http"
	"path"
	"strings"
	"sync"
	"time"
)

const (
	rateCapacity = 8192
	scanCapacity = 2048
	sourceIdle   = 15 * time.Minute
	scanWindow   = time.Minute
	scanBan      = 10 * time.Minute
	mixedSignals = 6
	totalSignals = 12
)

type routeClass int

const (
	catalogRoute routeClass = iota
	searchRoute
	authRoute
	cartRoute
	apiRoute
	dynamicRoute
	mapsRoute
	pickupRoute
	imagesRoute
	staticRoute
	routeCount
)

// Each class has its own token bucket. A Next.js navigation can prefetch many
// pages, chunks and images; loading map tiles must not exhaust checkout tokens.
var routeLimits = [routeCount]struct {
	name     string
	burst    int
	interval time.Duration // time to replenish one token
}{
	catalogRoute: {"catalog", 80, time.Second / 8},
	searchRoute:  {"search", 30, time.Second / 3},
	authRoute:    {"auth", 12, 2 * time.Second},
	cartRoute:    {"cart", 40, time.Second / 4},
	apiRoute:     {"api", 60, time.Second / 8},
	dynamicRoute: {"dynamic", 80, time.Second / 10},
	mapsRoute:    {"maps", 160, time.Second / 16},
	pickupRoute:  {"pickup", 40, time.Second / 4},
	imagesRoute:  {"images", 200, time.Second / 25},
	staticRoute:  {"static", 300, time.Second / 50},
}

func routeForLimit(r *http.Request) routeClass {
	p := path.Clean(r.URL.Path)
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		switch {
		case strings.HasPrefix(p, "/_next/static/"), strings.HasPrefix(p, "/brand/"),
			p == "/favicon.ico", p == "/favicon.svg", p == "/apple-touch-icon.png",
			p == "/icon-192.png", p == "/icon-512.png":
			return staticRoute
		case p == "/_next/image", strings.HasPrefix(p, "/uploads/products/"),
			strings.HasPrefix(p, "/api/review-images/"), strings.HasPrefix(p, "/generated/"):
			return imagesRoute
		case strings.HasPrefix(p, "/api/maps/tiles/"):
			return mapsRoute
		case p == "/api/delivery/ozon/points", p == "/api/delivery/fivepost/points":
			return pickupRoute
		}
	}
	switch {
	case p == "/search", p == "/api/catalog/suggestions":
		return searchRoute
	case p == "/catalog", strings.HasPrefix(p, "/catalog/"):
		if r.URL.Query().Get("q") != "" {
			return searchRoute
		}
		return catalogRoute
	case p == "/login", strings.HasPrefix(p, "/login/"), p == "/register",
		p == "/forgot-password", p == "/admin-login-confirm", strings.HasPrefix(p, "/api/auth/"):
		return authRoute
	case p == "/cart", p == "/checkout", strings.HasPrefix(p, "/checkout/"):
		return cartRoute
	case p == "/api", strings.HasPrefix(p, "/api/"):
		return apiRoute
	default:
		return dynamicRoute
	}
}

// Separate LRU tables prevent routine browsing from displacing active bans.
// The keys are canonical IPs supplied by the gateway. No per-path or per-query
// state is retained. All table access is under limiter.mu.
type sourceTable[T any] struct {
	capacity int
	byIP     map[string]*list.Element
	recent   list.List
}

type sourceState[T any] struct {
	ip    string
	last  time.Time
	value T
}

func newSourceTable[T any](capacity int) sourceTable[T] {
	return sourceTable[T]{capacity: capacity, byIP: make(map[string]*list.Element)}
}

func (t *sourceTable[T]) get(ip string, now time.Time, create bool) *T {
	// Bound cleanup work per call, even on the first request after a long pause.
	for range 4 {
		old := t.recent.Back()
		if old == nil || now.Sub(old.Value.(*sourceState[T]).last) < sourceIdle {
			break
		}
		delete(t.byIP, t.recent.Remove(old).(*sourceState[T]).ip)
	}
	if elem := t.byIP[ip]; elem != nil {
		s := elem.Value.(*sourceState[T])
		if now.Sub(s.last) >= sourceIdle {
			t.recent.Remove(elem)
			delete(t.byIP, ip)
		} else {
			if create {
				t.recent.MoveToFront(elem)
				s.last = now
			}
			return &s.value
		}
	}
	if !create {
		return nil
	}
	if len(t.byIP) >= t.capacity {
		delete(t.byIP, t.recent.Remove(t.recent.Back()).(*sourceState[T]).ip)
	}
	s := &sourceState[T]{ip: ip, last: now}
	t.byIP[ip] = t.recent.PushFront(s)
	return &s.value
}

type scanEvent struct {
	at    time.Time
	class uint8
}

type scanState struct {
	events [totalSignals]scanEvent
	next   int
	until  time.Time
}

type limiter struct {
	mu    sync.Mutex
	rates sourceTable[[routeCount]time.Time]
	scans sourceTable[scanState]
}

func newLimiter() *limiter {
	return &limiter{
		rates: newSourceTable[[routeCount]time.Time](rateCapacity),
		scans: newSourceTable[scanState](scanCapacity),
	}
}

// Only known, trusted rule hits are signals. Never count ordinary 404s,
// token-bucket rejections or free-form visitor-supplied categories.
func (l *limiter) signal(ip, category string, now time.Time) bool {
	var class uint8
	switch category {
	case "sensitive":
		class = 1
	case "foreign", "unsupported":
		class = 2
	case "private":
		class = 4
	case "appsec":
		class = 8
	default:
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	s := l.scans.get(ip, now, true)
	if now.Before(s.until) {
		return false // no extension or extra notification while already banned
	}
	s.events[s.next] = scanEvent{at: now, class: class}
	s.next = (s.next + 1) % len(s.events)
	var classes uint8
	n := 0
	for _, event := range s.events {
		if event.class != 0 && now.Sub(event.at) < scanWindow {
			classes |= event.class
			n++
		}
	}
	mixed := classes&(classes-1) != 0
	if n >= totalSignals || (n >= mixedSignals && mixed) {
		*s = scanState{until: now.Add(scanBan)}
		return true
	}
	return false
}

func retrySeconds(delay time.Duration) int {
	return int((delay + time.Second - 1) / time.Second)
}

func (l *limiter) check(r *http.Request, ip string, now time.Time) (string, int) {
	if observeOnly(r) || ((r.Method == http.MethodGet || r.Method == http.MethodHead) &&
		strings.TrimSuffix(r.URL.EscapedPath(), "/") == "/api/health") {
		return "", 0
	}
	class := routeForLimit(r)
	rule := routeLimits[class]
	l.mu.Lock()
	defer l.mu.Unlock()
	if s := l.scans.get(ip, now, false); s != nil && now.Before(s.until) {
		return "scanner", retrySeconds(s.until.Sub(now))
	}
	// The time the bucket will next be full encodes its exact token debt.
	// Rejected attempts don't consume tokens or defer recovery.
	buckets := l.rates.get(ip, now, true)
	full := buckets[class]
	if full.Before(now) {
		full = now
	}
	full = full.Add(rule.interval)
	if delay := full.Sub(now) - time.Duration(rule.burst)*rule.interval; delay > 0 {
		return rule.name, retrySeconds(delay)
	}
	buckets[class] = full
	return rule.name, 0
}
