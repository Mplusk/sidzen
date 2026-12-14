package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func testGateway(t *testing.T, mode string, engine, app http.HandlerFunc) *gateway {
	t.Helper()
	check := httptest.NewServer(engine)
	t.Cleanup(check.Close)
	origin := httptest.NewServer(app)
	t.Cleanup(origin.Close)
	g := newGateway(mode, "fake-server-key", check.URL+"/", strings.TrimPrefix(origin.URL, "http://"))
	t.Cleanup(g.client.CloseIdleConnections)
	return g
}

func request(verb, uri string, body io.Reader) *http.Request {
	r := httptest.NewRequest(verb, uri, body)
	r.Host = shop
	r.Header.Set(clientHeader, "192.0.2.34")
	r.Header.Set(protoHeader, "HTTP/2.0")
	return r
}

func send(g *gateway, r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	g.ServeHTTP(w, r)
	return w
}

func TestRawRequestAndTrustBoundary(t *testing.T) {
	const target = "/checkout/a%2Fb?session=abc%2F123&b=2;b=4&b=1"
	const body = "{ \"note\" : \"тест\" }\r\n"
	verify := func(r *http.Request) {
		b, err := io.ReadAll(r.Body)
		if err != nil || string(b) != body {
			t.Error("body changed")
		}
		for k, want := range map[string]string{
			"X-Forwarded-Host": shop, "X-Forwarded-Proto": "https", "X-Forwarded-For": "192.0.2.34",
			"X-Real-IP": "192.0.2.34", clientHeader: "192.0.2.34", protoHeader: "",
			"X-Forwarded-Port": "", "Forwarded": "", "Cookie": "example=test",
			"Content-Type": "application/json", "X-Signature": "test-signature", "X-CrowdSec-Injected": "",
		} {
			if r.Header.Get(k) != want {
				t.Errorf("incorrect header %s", k)
			}
		}
	}
	g := testGateway(t, "enforce", func(w http.ResponseWriter, r *http.Request) {
		verify(r)
		if r.Method != "POST" || r.RequestURI != "/" {
			t.Error("wrong inspection target")
		}
		for k, want := range map[string]string{
			"Host": shop, "Uri": target, "Ip": "192.0.2.34", "Verb": "PATCH",
			"Http-Version": "20", "User-Agent": "gateway-test", "Api-Key": "fake-server-key",
		} {
			if r.Header.Get("X-Crowdsec-Appsec-"+k) != want {
				t.Errorf("incorrect AppSec header %s", k)
			}
		}
		w.WriteHeader(200)
	}, func(w http.ResponseWriter, r *http.Request) {
		verify(r)
		if r.RequestURI != target || r.Host != shop || r.Method != "PATCH" {
			t.Error("incorrect origin target")
		}
		for k := range r.Header {
			if strings.HasPrefix(strings.ToLower(k), "x-crowdsec-") {
				t.Error("AppSec header leaked")
			}
		}
		w.Header().Add("Set-Cookie", "a=1")
		w.Header().Add("Set-Cookie", "b=2")
		w.WriteHeader(201)
	})
	r := request("PATCH", target, strings.NewReader(body))
	for k, v := range map[string]string{
		"User-Agent": "gateway-test", "Cookie": "example=test", "Content-Type": "application/json",
		"X-Signature": "test-signature", "X-CrowdSec-Appsec-Api-Key": "incoming",
		"X-Crowdsec-Injected": "incoming", "X-Crowdsec-Appsec-Ip": "incoming",
		"Forwarded": "incoming", "X-Forwarded-Port": "81", "X-Forwarded-For": "incoming",
		"X-Real-IP": "incoming", "X-Forwarded-Host": "incoming", "X-Forwarded-Proto": "http",
	} {
		r.Header.Set(k, v)
	}
	w := send(g, r)
	if w.Code != 201 || len(w.Header().Values("Set-Cookie")) != 2 || g.count.allowed.Load() != 1 {
		t.Fatal("proxy failed")
	}
}

func TestDecisionModes(t *testing.T) {
	const ban = "{\"action\":\"ban\",\"http_status\":403}"
	for _, tc := range []struct {
		name, mode, verb, target string
		status                   int
		body                     string
		want                     int
	}{
		{"monitor", "monitor", "GET", "/test", 403, ban, 204},
		{"enforce", "enforce", "GET", "/test", 403, ban, 403},
		{"payment", "enforce", "POST", "/api/payments/yookassa/?v=1", 403, ban, 204},
		{"payment2", "enforce", "POST", "/api/payments/tochka", 403, ban, 204},
		{"fiscal", "enforce", "POST", "/api/fiscal/cloudkassir/", 403, ban, 204},
		{"social", "enforce", "GET", "/api/auth/social/vk/callback/?code=demo", 403, ban, 204},
		{"social2", "enforce", "GET", "/api/auth/social/google/callback", 403, ban, 204},
		{"social3", "enforce", "GET", "/api/auth/social/yandex/callback/", 403, ban, 204},
		{"wrong method", "enforce", "GET", "/api/payments/yookassa/", 403, ban, 403},
		{"similar path", "enforce", "POST", "/api/payments/yookassa/other", 403, ban, 403},
		{"unknown provider", "enforce", "GET", "/api/auth/social/other/callback", 403, ban, 403},
		{"allow", "enforce", "GET", "/", 200, ban, 204},
		{"auth error", "enforce", "GET", "/", 401, ban, 204},
		{"engine error", "enforce", "GET", "/", 500, ban, 204},
		{"malformed", "enforce", "GET", "/", 403, ban + "x", 204},
		{"unexpected action", "enforce", "GET", "/", 403, "{\"action\":\"challenge\"}", 204},
		{"oversize response", "enforce", "GET", "/", 403, ban + strings.Repeat(" ", 4096), 204},
		{"redirect", "enforce", "GET", "/", 302, "", 204},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var checks, calls atomic.Int32
			g := testGateway(t, tc.mode, func(w http.ResponseWriter, r *http.Request) {
				checks.Add(1)
				if r.Method != "GET" || r.Header.Get("X-Crowdsec-Appsec-Verb") != tc.verb {
					t.Error("wrong inspection method")
				}
				w.Header().Set("Location", "/redirect")
				w.WriteHeader(tc.status)
				io.WriteString(w, tc.body)
			}, func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.WriteHeader(204)
			})
			result := send(g, request(tc.verb, tc.target, nil))
			if result.Code != tc.want || checks.Load() != 1 || calls.Load()+int32(g.count.blocked.Load()) != 1 {
				t.Fatalf("status %d, checks %d, forwarded %d", result.Code, checks.Load(), calls.Load())
			}
			if tc.status == 403 && tc.body == ban && tc.want == 204 && g.count.observed.Load() != 1 {
				t.Error("observation missing")
			}
			if tc.want == 403 && result.Header().Get("Cache-Control") != "no-store" {
				t.Error("cached denial")
			}
		})
	}
}

func TestUploadReplay(t *testing.T) {
	for _, tc := range []struct {
		name    string
		size    int
		chunked bool
	}{
		{"limit", inspectLimit, false},
		{"large", inspectLimit + 1, false},
		{"chunked", 12000, true},
		{"large chunked", inspectLimit + 50000, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := bytes.Repeat([]byte{0xFE}, tc.size)
			raw[tc.size-1] = 0xAB
			g := testGateway(t, "enforce", func(w http.ResponseWriter, r *http.Request) {
				b, err := io.ReadAll(r.Body)
				if err != nil {
					t.Error(err)
				}
				if tc.size > inspectLimit {
					if len(b) != 0 || r.Method != "GET" || r.Header.Get("Content-Encoding") != "" {
						t.Error("expected header-only inspection")
					}
				} else if !bytes.Equal(raw, b) || r.Method != "POST" {
					t.Error("wrong inspection body")
				}
				w.WriteHeader(200)
			}, func(w http.ResponseWriter, r *http.Request) {
				b, err := io.ReadAll(r.Body)
				if err != nil || !bytes.Equal(raw, b) || r.Method != "POST" || r.Header.Get("Content-Type") != "application/octet-stream" {
					t.Error("upload changed")
				}
				w.WriteHeader(201)
			})
			r := request("POST", "/admin/products/test/", bytes.NewReader(raw))
			r.Header.Set("Content-Type", "application/octet-stream")
			if tc.chunked {
				r.ContentLength = -1
				r.TransferEncoding = []string{"chunked"}
			}
			if send(g, r).Code != 201 || g.count.allowed.Load() != 1 || (g.count.headerOnly.Load() == 1) != (tc.size > inspectLimit) {
				t.Fatal("wrong upload outcome")
			}
		})
	}
}

func TestUnavailableEngine(t *testing.T) {
	var calls atomic.Int32
	g := testGateway(t, "enforce", func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(100 * time.Millisecond)
		w.WriteHeader(403)
		io.WriteString(w, "{\"action\":\"ban\"}")
	}, func(w http.ResponseWriter, r *http.Request) {
		b, err := io.ReadAll(r.Body)
		if err != nil || string(b) != "demo" {
			t.Error("body lost on fallback")
		}
		calls.Add(1)
		w.WriteHeader(201)
	})
	if g.client.Timeout > 250*time.Millisecond || g.client.Timeout == 0 {
		t.Fatal("AppSec timeout too long")
	}
	g.client.Timeout = 15 * time.Millisecond
	call := func() {
		if send(g, request("POST", "/checkout/", strings.NewReader("demo"))).Code != 201 {
			t.Fatal("request not delivered")
		}
	}
	call()
	for range cap(g.slots) {
		g.slots <- struct{}{}
	}
	call()
	if calls.Load() != 2 || g.count.timeouts.Load() != 1 || g.count.saturated.Load() != 1 {
		t.Fatal("fallback or counters incorrect")
	}
}

func TestInvalidInputAndPrivateStats(t *testing.T) {
	unexpected := func(http.ResponseWriter, *http.Request) { t.Error("unexpected outbound request") }
	g := testGateway(t, "enforce", unexpected, unexpected)
	r := request("GET", "/?customer=example", nil)
	r.Host = "other.example"
	if send(g, r).Code != 421 {
		t.Fatal("unexpected host accepted")
	}
	r = request("GET", "/", nil)
	r.Header.Add(clientHeader, "192.0.2.35")
	if send(g, r).Code != 400 {
		t.Fatal("ambiguous address accepted")
	}
	r = request("POST", "/", strings.NewReader("short"))
	r.ContentLength = 100
	if send(g, r).Code != 400 {
		t.Fatal("truncated request accepted")
	}
	w := httptest.NewRecorder()
	g.stats(w, request("GET", "/stats", nil))
	var stats map[string]any
	if json.Unmarshal(w.Body.Bytes(), &stats) != nil || stats["bad_requests"] != float64(3) || stats["mode"] != "enforce" {
		t.Fatal("incorrect stats")
	}
	for _, value := range []string{"customer", "192.0.2.", "fake-server-key", "other.example"} {
		if strings.Contains(w.Body.String(), value) {
			t.Fatal("private data in metrics")
		}
	}
}
