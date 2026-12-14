package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestCanceledNavigationIsNotAnOutage(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	g := testGateway(t, "enforce", func(w http.ResponseWriter, _ *http.Request) {
		cancel()
		w.WriteHeader(200)
	}, func(http.ResponseWriter, *http.Request) { t.Error("abandoned request reached shop") })
	send(g, request("GET", "/_next/static/demo.js", nil).WithContext(ctx))
	if g.count.engineErrors.Load() != 0 || g.count.upstreamErrors.Load() != 0 ||
		g.count.timeouts.Load() != 0 || g.count.clientCanceled.Load() != 1 {
		t.Fatal("canceled navigation counted as infrastructure failure")
	}
}

func TestCRSRollout(t *testing.T) {
	var calls atomic.Int32
	g := testGateway(t, "enforce", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(200)
	}, func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(204)
	})
	crs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		if len(b) > 32768 {
			t.Error("large body sent to CRS")
		}
		w.WriteHeader(403)
		io.WriteString(w, "{\"action\":\"ban\"}")
	}))
	defer crs.Close()
	g.crs = crs.URL
	if send(g, request("GET", "/catalog/", nil)).Code != 204 {
		t.Fatal("blocked during observation")
	}
	g.crsMode.Store("canary")
	n := 0
	for i := 1; i < 255; i++ {
		ip := fmt.Sprintf("192.0.2.%d", i)
		if g.applyCRS(ip) {
			n++
		}
	}
	if n == 0 || n > 60 {
		t.Fatal("bad canary")
	}
	g.crsMode.Store("enforce")
	if send(g, request("POST", "/cart/", strings.NewReader(strings.Repeat("x", 40000)))).Code != 403 {
		t.Fatal("missing decision")
	}
	if send(g, request("POST", "/api/payments/yookassa/", nil)).Code != 204 ||
		g.count.crsBlocked.Load() != 1 || g.count.crsObserved.Load() != 2 || calls.Load() != 2 {
		t.Fatal("bad callback or metrics")
	}
}

func TestLimitsBeforeInspection(t *testing.T) {
	var inspected atomic.Int32
	g := testGateway(t, "enforce", func(w http.ResponseWriter, _ *http.Request) {
		inspected.Add(1)
		w.WriteHeader(200)
	}, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) })
	for range routeLimits[authRoute].burst {
		send(g, request("GET", "/login/", nil))
	}
	limited := send(g, request("GET", "/login/", nil))
	if limited.Code != 429 || limited.Header().Get("Retry-After") == "" ||
		inspected.Load() != int32(routeLimits[authRoute].burst) {
		t.Fatal("wrong 429")
	}
	for range totalSignals {
		w := httptest.NewRecorder()
		g.scanner(w, request("GET", "/foreign", nil))
		if w.Code != 404 {
			t.Fatal("not denied")
		}
	}
	if send(g, request("GET", "/", nil)).Code != 403 || g.count.scannerBans.Load() != 1 ||
		send(g, request("POST", "/api/payments/tochka/", nil)).Code != 204 {
		t.Fatal("scanner block or callback policy")
	}
}

func TestIndependentAssetCapacity(t *testing.T) {
	var inspected atomic.Int32
	g := testGateway(t, "enforce", func(w http.ResponseWriter, _ *http.Request) {
		inspected.Add(1)
		w.WriteHeader(200)
	}, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) })
	for range cap(g.assets) {
		g.assets <- struct{}{}
	}
	send(g, request("GET", "/_next/static/demo.js", nil))
	send(g, request("GET", "/_next/image?url=demo", nil))
	send(g, request("GET", "/api/maps/tiles/demo", nil))
	send(g, request("POST", "/checkout/", strings.NewReader("demo")))
	send(g, request("GET", "/_next/static/demo.js", strings.NewReader("demo")))
	send(g, request("GET", "/cart/", nil))
	if g.count.saturated.Load() != 3 || inspected.Load() != 3 {
		t.Fatal("asset capacity must not affect customer actions")
	}
	<-g.assets
	send(g, request("GET", "/_next/static/demo.js", nil))
	if inspected.Load() != 4 {
		t.Fatal("assets must still reach AppSec")
	}
}
