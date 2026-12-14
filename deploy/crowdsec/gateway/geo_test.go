package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const geoTestFlags = `{"denyCN":true,"denyUA":true}`

func geoRow(first, last, country string) string {
	a, b := netip.MustParseAddr(first).As16(), netip.MustParseAddr(last).As16()
	return string(a[:]) + string(b[:]) + country
}

func geoFixture() string {
	return "SIDGEO1\n2026-12\n" +
		geoRow("192.0.2.0", "192.0.2.63", "CN") +
		geoRow("192.0.2.127", "192.0.2.127", "RU") +
		geoRow("2001:db8::1", "2001:db8::ffff", "UA")
}

func putGeo(t *testing.T, dir, filename, data string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, filename), []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestGeoLookupAndHotReload(t *testing.T) {
	dir := t.TempDir()
	var f geoFilter
	ip := netip.MustParseAddr("192.0.2.34")
	if f.denied(ip, true) {
		t.Fatal("startup without database")
	}
	putGeo(t, dir, "geo.bin", geoFixture())
	f.reload(dir)
	first := f.active.Load()
	for raw, expected := range map[string]string{
		"192.0.2.0": "CN", "::ffff:192.0.2.63": "CN", "192.0.2.64": "ZZ",
		"192.0.2.127": "RU", "192.0.2.128": "ZZ", "2001:db8::1": "UA",
		"2001:db8::ffff": "UA", "2001:db8::1:0": "ZZ", "127.0.0.1": "ZZ",
	} {
		if got := first.country(netip.MustParseAddr(raw)); got != expected {
			t.Errorf("%s matched %s, expected %s", raw, got, expected)
		}
	}
	if first.policyReady || f.denied(ip, true) {
		t.Fatal("blocked without settings")
	}
	putGeo(t, dir, "geo.json", geoTestFlags)
	f.reload(dir)
	if !f.denied(ip, true) || first.policyReady || &first.ranges[0] != &f.active.Load().ranges[0] {
		t.Fatal("flag change must not mutate previous snapshot or reload unchanged database")
	}
	for _, bad := range []string{
		`{}`, `{"denyCN":false}`, `{"denyCN":null,"denyUA":false}`,
		`{"denyCN":false,"denyUA":"false"}`, `{"denyCN":false,"denyUA":false,"denyRU":true}`,
		geoTestFlags + ` {}`, strings.Repeat(" ", 513) + `{"denyCN":false,"denyUA":false}`,
	} {
		putGeo(t, dir, "geo.json", bad)
		f.reload(dir)
		if !f.denied(ip, true) || !f.active.Load().denyUA {
			t.Fatal("malformed settings changed a working policy")
		}
	}
	putGeo(t, dir, "geo.json", `{"denyCN":false,"denyUA":true}`)
	f.reload(dir)
	if f.denied(ip, true) || !f.denied(netip.MustParseAddr("2001:db8::1"), true) {
		t.Fatal("country toggles must be independent")
	}

	path := filepath.Join(dir, "geo.bin")
	for i, bad := range []string{
		geoFixture()[:geoHeader], geoFixture() + "x", strings.Replace(geoFixture(), "SIDGEO1", "UNKNOWN", 1),
		strings.Replace(geoFixture(), "2026-12", "2026-13", 1), strings.Replace(geoFixture(), "CN", "ca", 1),
		geoFixture()[:geoHeader] + geoRow("192.0.2.2", "192.0.2.1", "CN"),
		geoFixture() + geoRow("2001:db8::ffff", "2001:db8::1:0", "RU"),
		geoFixture() + geoRow("192.0.2.65", "192.0.2.80", "RU"),
	} {
		putGeo(t, dir, "geo.bin", bad)
		mtime := time.Unix(1_750_000_000+int64(i), 0)
		if err := os.Chtimes(path, mtime, mtime); err != nil {
			t.Fatal(err)
		}
		f.reload(dir)
		if &first.ranges[0] != &f.active.Load().ranges[0] {
			t.Fatal("invalid database replaced the working version")
		}
	}
	putGeo(t, dir, "geo.bin", strings.Replace(geoFixture(), "2026-12", "2027-01", 1))
	f.reload(dir)
	if f.active.Load().database != "2027-01" || first.database != "2026-12" {
		t.Fatal("release replacement failed")
	}
}

func TestGeoEnforcementAndPrivateStats(t *testing.T) {
	dir := t.TempDir()
	putGeo(t, dir, "geo.bin", geoFixture())
	putGeo(t, dir, "geo.json", geoTestFlags)
	var checks, calls atomic.Int32
	g := testGateway(t, "enforce", func(w http.ResponseWriter, _ *http.Request) {
		checks.Add(1)
		w.WriteHeader(200)
	}, func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(204)
	})
	g.geo.reload(dir)
	if got := send(g, httptest.NewRequest("GET", "/api/health/", nil)); got.Code != 204 {
		t.Fatal("gateway probe must work")
	}
	for _, tc := range []struct {
		ip, method, uri string
		want            int
	}{
		{"192.0.2.34", "GET", "/catalog/", 403},
		{"::ffff:192.0.2.34", "GET", "/cart/", 403},
		{"2001:db8::7", "POST", "/checkout/", 403},
		{"192.0.2.127", "GET", "/catalog/", 204},
		{"192.0.2.91", "GET", "/", 204},
		{"192.0.2.34", "POST", "/api/payments/yookassa/", 204},
		{"192.0.2.34", "GET", "/api/payments/yookassa/", 403},
		{"2001:db8::1", "GET", "/api/auth/social/vk/callback/?code=demo", 204},
		{"2001:db8::1", "GET", "/api/auth/social/vk/callback/other", 403},
		{"invalid", "GET", "/", 400},
	} {
		r := request(tc.method, tc.uri, nil)
		r.Header.Set(clientHeader, tc.ip)
		r.Header.Set("X-Forwarded-For", "192.0.2.127")
		r.Header.Set("CF-IPCountry", "RU")
		w := send(g, r)
		if w.Code != tc.want {
			t.Fatalf("%s %s: got %d expected %d", tc.method, tc.uri, w.Code, tc.want)
		}
		if w.Code == 403 && (w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(w.Body.String(), "https://db-ip.com")) {
			t.Fatal("missing cache policy or attribution")
		}
	}
	g.mode = "monitor"
	if send(g, request("GET", "/catalog/", nil)).Code != 204 || checks.Load() != 5 || calls.Load() != 5 {
		t.Fatal("expected blocked requests to stop before AppSec and monitor mode to allow requests")
	}
	w := httptest.NewRecorder()
	g.stats(w, httptest.NewRequest("GET", "/stats", nil))
	var result struct {
		Blocked, RateLimited uint64
		Geo                  struct {
			Database                            string
			PolicyReady, DenyCN, DenyUA         bool
			Blocked                             uint64
			RequestsByCountry, BlockedByCountry map[string]uint64
		}
	}
	if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	s := result.Geo
	if s.Database != "2026-12" || !s.PolicyReady || !s.DenyCN || !s.DenyUA ||
		s.Blocked != 5 || s.BlockedByCountry["CN"] != 3 || s.BlockedByCountry["UA"] != 2 ||
		s.RequestsByCountry["CN"] != 5 || s.RequestsByCountry["UA"] != 3 ||
		s.RequestsByCountry["RU"] != 1 || s.RequestsByCountry["ZZ"] != 1 ||
		result.Blocked != 0 || result.RateLimited != 0 || strings.Contains(w.Body.String(), "192.0.2.") ||
		strings.Contains(w.Body.String(), "db8") || strings.Contains(w.Body.String(), "demo") {
		t.Fatalf("unexpected or non-aggregate stats: %s", w.Body.String())
	}
}
