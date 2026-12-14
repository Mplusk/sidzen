// The only ingress to this private service must be SIDZEN's Caddy instance.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"os"
	"os/signal"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	shop          = "sidzen.shop"
	clientHeader  = "X-Sidzen-Client-IP"
	protoHeader   = "X-Sidzen-HTTP-Protocol"
	keyFile       = "/run/secrets/bouncer_key_sidzen"
	inspectLimit  = 2 << 20
	checkLimit    = 16
	engineTimeout = 240 * time.Millisecond
	statsAddr     = "127.0.0.1:9090"
)

type counters struct {
	requests, allowed, blocked, observed, callbacks atomic.Uint64
	headerOnly, saturated, engineErrors, timeouts   atomic.Uint64
	badRequests, upstreamErrors                     atomic.Uint64
}

type gateway struct {
	mode, key, engine string
	client            *http.Client
	origin            *httputil.ReverseProxy
	slots             chan struct{}
	count             counters
}

func newGateway(mode, key, engine, app string) *gateway {
	g := &gateway{
		mode: mode, key: key, engine: engine, slots: make(chan struct{}, checkLimit),
		client: &http.Client{
			Timeout: engineTimeout,
			// Never follow a redirect with the private API key or the customer's request.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
			Transport: &http.Transport{
				DisableCompression: true, MaxIdleConnsPerHost: checkLimit,
				IdleConnTimeout: 30 * time.Second, MaxResponseHeaderBytes: 32 << 10,
			},
		},
	}
	g.origin = &httputil.ReverseProxy{
		Rewrite: func(p *httputil.ProxyRequest) {
			// No URL joining or query re-encoding. Signed requests keep their raw target.
			p.Out.URL.Scheme, p.Out.URL.Host = "http", app
			p.Out.URL.RawQuery = p.In.URL.RawQuery
			p.Out.Host = shop
			setForwarding(p.Out.Header, p.In.Header.Get(clientHeader))
		},
		Transport: &http.Transport{
			DisableCompression: true, MaxIdleConnsPerHost: 32,
			DialContext:           (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
			ResponseHeaderTimeout: 180 * time.Second,
			IdleConnTimeout:       60 * time.Second,
		},
		ErrorLog: log.New(io.Discard, "", 0),
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			g.count.upstreamErrors.Add(1)
			reject(w, http.StatusBadGateway)
		},
	}
	return g
}

func setForwarding(h http.Header, ip string) {
	for name := range h {
		lower := strings.ToLower(name)
		if strings.HasPrefix(lower, "x-crowdsec-") || strings.HasPrefix(lower, "x-forwarded-") {
			delete(h, name)
		}
	}
	h.Del("Forwarded")
	h.Del(protoHeader)
	h.Set(clientHeader, ip)
	h.Set("X-Real-IP", ip)
	h.Set("X-Forwarded-For", ip)
	h.Set("X-Forwarded-Host", shop)
	h.Set("X-Forwarded-Proto", "https")
}

func observeOnly(r *http.Request) bool {
	switch strings.TrimSuffix(r.URL.EscapedPath(), "/") {
	case "/api/payments/yookassa", "/api/payments/tochka", "/api/fiscal/cloudkassir":
		return r.Method == http.MethodPost
	case "/api/auth/social/google/callback", "/api/auth/social/yandex/callback", "/api/auth/social/vk/callback":
		return r.Method == http.MethodGet
	}
	return false
}

func reject(w http.ResponseWriter, status int) {
	w.Header().Set("Cache-Control", "no-store")
	http.Error(w, http.StatusText(status), status)
}

func (g *gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Caddy checks both upstreams independently. Public health requests go
	// directly to the shop, and cannot be answered by this local probe.
	if r.Method == http.MethodGet && r.URL.Path == "/api/health/" && r.Header.Get(clientHeader) == "" {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	g.count.requests.Add(1)
	if !strings.EqualFold(r.Host, shop) && !strings.EqualFold(r.Host, shop+":443") {
		g.count.badRequests.Add(1)
		reject(w, http.StatusMisdirectedRequest)
		return
	}
	ip, err := netip.ParseAddr(r.Header.Get(clientHeader))
	if err != nil || ip.Zone() != "" || len(r.Header.Values(clientHeader)) != 1 || r.Method == "CONNECT" || r.URL.IsAbs() {
		g.count.badRequests.Add(1)
		reject(w, http.StatusBadRequest)
		return
	}
	r.Header.Set(clientHeader, ip.Unmap().String())
	callback := observeOnly(r)
	if callback {
		g.count.callbacks.Add(1)
	}
	ban, err := g.inspect(r)
	if err != nil {
		// Incomplete client data must never become a valid, truncated origin request.
		g.count.badRequests.Add(1)
		reject(w, http.StatusBadRequest)
		return
	}
	if ban {
		if g.mode == "enforce" && !callback {
			g.count.blocked.Add(1)
			reject(w, http.StatusForbidden)
			return
		}
		g.count.observed.Add(1)
	}
	g.origin.ServeHTTP(w, r)
}

// For known large uploads don't buffer any bytes. For a chunked body, look one
// byte past the limit and replay the entire prefix followed by the live stream.
func inspectionBody(r *http.Request) ([]byte, bool, error) {
	if r.ContentLength > inspectLimit {
		return nil, true, nil
	}
	if r.Body == nil || r.Body == http.NoBody {
		return nil, false, nil
	}
	var data []byte
	var err error
	if r.ContentLength > 0 {
		data = make([]byte, int(r.ContentLength))
		_, err = io.ReadFull(r.Body, data)
	} else {
		data, err = io.ReadAll(io.LimitReader(r.Body, inspectLimit+1))
	}
	if err != nil {
		return nil, false, err
	}
	r.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(data), r.Body), r.Body}
	if len(data) > inspectLimit {
		return nil, true, nil
	}
	return data, false, nil
}

func (g *gateway) inspect(r *http.Request) (bool, error) {
	select {
	case g.slots <- struct{}{}:
		defer func() { <-g.slots }()
	default:
		g.count.saturated.Add(1)
		return false, nil
	}
	data, large, err := inspectionBody(r)
	if err != nil {
		return false, err
	}
	if large {
		g.count.headerOnly.Add(1)
	}
	ban, err := g.decision(r, data, large)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			g.count.timeouts.Add(1)
		} else {
			g.count.engineErrors.Add(1)
		}
		return false, nil
	}
	if !ban {
		g.count.allowed.Add(1)
	}
	return ban, nil
}

func (g *gateway) decision(r *http.Request, data []byte, large bool) (bool, error) {
	method := http.MethodGet
	if len(data) != 0 {
		method = http.MethodPost
	}
	q, err := http.NewRequestWithContext(r.Context(), method, g.engine, bytes.NewReader(data))
	if err != nil {
		return false, err
	}
	h := r.Header.Clone()
	q.Header = h
	ip := r.Header.Get(clientHeader)
	setForwarding(h, ip)
	for _, line := range h.Values("Connection") {
		for _, name := range strings.Split(line, ",") {
			h.Del(strings.TrimSpace(name))
		}
	}
	for _, name := range []string{"Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization",
		"Proxy-Connection", "Te", "Trailer", "Transfer-Encoding", "Upgrade", "Content-Length", "Expect"} {
		h.Del(name)
	}
	if large {
		h.Del("Content-Encoding")
		h.Del("Content-Type")
	}
	version := "11"
	switch r.Header.Get(protoHeader) {
	case "HTTP/1.0":
		version = "10"
	case "HTTP/2", "HTTP/2.0":
		version = "20"
	case "HTTP/3", "HTTP/3.0":
		version = "30"
	}
	h.Set("X-Crowdsec-Appsec-Ip", ip)
	h.Set("X-Crowdsec-Appsec-Host", shop)
	h.Set("X-Crowdsec-Appsec-Verb", r.Method)
	h.Set("X-Crowdsec-Appsec-Uri", r.URL.RequestURI())
	h.Set("X-Crowdsec-Appsec-Api-Key", g.key)
	h.Set("X-Crowdsec-Appsec-User-Agent", r.UserAgent())
	h.Set("X-Crowdsec-Appsec-Http-Version", version)
	if len(r.TransferEncoding) > 0 {
		h.Set("X-Crowdsec-Appsec-Transfer-Encoding", strings.Join(r.TransferEncoding, ", "))
	}
	resp, err := g.client.Do(q)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4097))
	if err != nil {
		return false, err
	}
	if resp.StatusCode == http.StatusOK {
		return false, nil
	}
	var result struct{ Action string }
	if resp.StatusCode == http.StatusForbidden && len(body) <= 4096 &&
		json.Unmarshal(body, &result) == nil && result.Action == "ban" {
		return true, nil
	}
	return false, errors.New("unexpected AppSec response")
}

func (g *gateway) stats(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet || r.URL.Path != "/stats" {
		reject(w, http.StatusNotFound)
		return
	}
	c := &g.count
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{
		"mode": g.mode, "requests": c.requests.Load(), "allowed": c.allowed.Load(),
		"blocked": c.blocked.Load(), "observed": c.observed.Load(), "callbacks": c.callbacks.Load(),
		"header_only": c.headerOnly.Load(), "saturated": c.saturated.Load(),
		"engine_errors": c.engineErrors.Load(), "timeouts": c.timeouts.Load(),
		"bad_requests": c.badRequests.Load(), "upstream_errors": c.upstreamErrors.Load(),
	})
}

func probe(command string) bool {
	client := &http.Client{Timeout: time.Second, Transport: &http.Transport{}}
	resp, err := client.Get("http://" + statsAddr + "/stats")
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return false
	}
	if command == "stats" {
		_, err = io.Copy(os.Stdout, resp.Body)
		return err == nil
	}
	conn, err := net.DialTimeout("tcp", "127.0.0.1:8080", time.Second)
	if err != nil {
		return false
	}
	conn.Close()
	return true
}

func main() {
	// Never send HTTP library diagnostics containing customer data to container logs.
	log.SetOutput(io.Discard)
	if len(os.Args) > 1 {
		if len(os.Args) != 2 || (os.Args[1] != "stats" && os.Args[1] != "health") || !probe(os.Args[1]) {
			os.Exit(1)
		}
		return
	}
	mode := os.Getenv("WAF_MODE")
	if mode == "" {
		mode = "monitor"
	}
	raw, err := os.ReadFile(keyFile)
	key := strings.TrimSpace(string(raw))
	if (mode != "monitor" && mode != "enforce") || err != nil || key == "" || strings.ContainsAny(key, "\r\n") {
		fmt.Fprintln(os.Stderr, "Invalid gateway mode or bouncer key")
		os.Exit(1)
	}
	g := newGateway(mode, key, "http://engine:7422/", "app:3000")
	private := &http.Server{Addr: statsAddr, Handler: http.HandlerFunc(g.stats), ReadHeaderTimeout: 3 * time.Second}
	front := &http.Server{
		Addr: ":8080", Handler: g, ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout: 5 * time.Minute, IdleTimeout: 60 * time.Second,
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	exited := make(chan error, 2)
	go func() { exited <- private.ListenAndServe() }()
	go func() { exited <- front.ListenAndServe() }()
	select {
	case <-exited:
		fmt.Fprintln(os.Stderr, "Gateway listener unavailable")
		os.Exit(1)
	case <-ctx.Done():
		drain, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		front.Shutdown(drain)
		private.Close()
	}
}
