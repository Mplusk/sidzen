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
	assetLimit    = 32
	engineTimeout = 240 * time.Millisecond
	statsAddr     = "127.0.0.1:9090"
)

type counters struct {
	clientCanceled                                  atomic.Uint64
	requests, allowed, blocked, observed, callbacks atomic.Uint64
	headerOnly, saturated, engineErrors, timeouts   atomic.Uint64
	badRequests, upstreamErrors                     atomic.Uint64
	crsBlocked, crsObserved, crsChecked, crsLimited atomic.Uint64
	scannerSignals, scannerBans, scannerDenied      atomic.Uint64
	rates                                           [routeCount]atomic.Uint64
}

type gateway struct {
	mode, key, engine string
	client            *http.Client
	origin            *httputil.ReverseProxy
	slots             chan struct{}
	assets            chan struct{}
	count             counters
	limits            *limiter
	started           time.Time
	crs               string
	crsMode           atomic.Value
	geo               geoFilter
}

func newGateway(mode, key, engine, app string) *gateway {
	g := &gateway{
		limits: newLimiter(), started: time.Now(),
		mode: mode, key: key, engine: engine, slots: make(chan struct{}, checkLimit),
		assets: make(chan struct{}, assetLimit),
		client: &http.Client{
			Timeout: engineTimeout,
			// Never follow a redirect with the private API key or the customer's request.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
			Transport: &http.Transport{
				DisableCompression: true, MaxIdleConnsPerHost: checkLimit + assetLimit,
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
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, _ error) {
			if errors.Is(r.Context().Err(), context.Canceled) {
				g.count.clientCanceled.Add(1)
				return
			}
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
	ip = ip.Unmap()
	r.Header.Set(clientHeader, ip.String())
	callback := observeOnly(r)
	if g.geo.denied(ip, g.mode == "enforce" && !callback) {
		rejectGeo(w)
		return
	}
	if g.mode == "enforce" && g.throttled(w, r) {
		return
	}
	if callback {
		g.count.callbacks.Add(1)
	}
	ban, crs, err := g.inspect(r)
	if errors.Is(r.Context().Err(), context.Canceled) {
		// Browser navigation may cancel a burst of in-flight assets. Do not
		// forward abandoned requests or mistake them for an AppSec outage.
		g.count.clientCanceled.Add(1)
		return
	}
	if err != nil {
		// Incomplete client data must never become a valid, truncated origin request.
		g.count.badRequests.Add(1)
		reject(w, http.StatusBadRequest)
		return
	}
	if crs && (callback || !g.applyCRS(r.Header.Get(clientHeader))) {
		g.count.crsObserved.Add(1)
		crs = false
	}
	if ban || crs {
		if g.mode == "enforce" && !callback {
			if crs {
				g.count.crsBlocked.Add(1)
			}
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

func (g *gateway) inspect(r *http.Request) (bool, bool, error) {
	// Browsers load whole bundles in parallel. Keep the bounded upload
	// pool available for customer actions. Both pools run the same rules.
	slots := g.slots
	if (r.Method == "GET" || r.Method == "HEAD") && r.ContentLength == 0 &&
		len(r.TransferEncoding) == 0 && (r.Body == nil || r.Body == http.NoBody) {
		switch routeForLimit(r) {
		case staticRoute, imagesRoute, mapsRoute:
			slots = g.assets
		}
	}
	select {
	case slots <- struct{}{}:
		defer func() { <-slots }()
	default:
		g.count.saturated.Add(1)
		return false, false, nil
	}
	data, large, err := inspectionBody(r)
	if err != nil {
		return false, false, err
	}
	if large {
		g.count.headerOnly.Add(1)
	}
	// Both policies share one inspection deadline, excluding upload time.
	parent := r.Context()
	ctx, cancel := context.WithTimeout(parent, engineTimeout)
	defer cancel()
	r = r.WithContext(ctx)
	ban, err := g.decision(r, g.engine, data, large)
	if ban {
		return true, false, nil
	}
	if err == nil && g.crs != "" {
		// Avoid parsing truncated JSON/multipart as malformed input. Virtual
		// patches inspect the larger bodies, CRS still checks the URI/headers.
		limited := large || len(data) > 32768
		if limited {
			data = nil
			g.count.crsLimited.Add(1)
		}
		var crs bool
		crs, err = g.decision(r, g.crs, data, limited)
		if err == nil {
			g.count.crsChecked.Add(1)
		}
		if crs {
			return false, true, nil
		}
	}
	if err != nil {
		if errors.Is(parent.Err(), context.Canceled) {
			return false, false, nil
		}
		if errors.Is(err, context.DeadlineExceeded) {
			g.count.timeouts.Add(1)
		} else {
			g.count.engineErrors.Add(1)
		}
		return false, false, nil
	}
	g.count.allowed.Add(1)
	return false, false, nil
}

func (g *gateway) decision(r *http.Request, engine string, data []byte, large bool) (bool, error) {
	method := http.MethodGet
	if len(data) != 0 {
		method = http.MethodPost
	}
	h := r.Header.Clone()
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
	} else if engine == g.crs && len(data) > 0 {
		data = crsBody(r, h, data)
	}
	q, err := http.NewRequestWithContext(r.Context(), method, engine, bytes.NewReader(data))
	if err != nil {
		return false, err
	}
	q.Header = h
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
	rates := make(map[string]uint64)
	var limited uint64
	for i, limit := range routeLimits {
		n := c.rates[i].Load()
		rates[limit.name] = n
		limited += n
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{
		"mode": g.mode, "requests": c.requests.Load(), "allowed": c.allowed.Load(),
		"uptimeSeconds": int64(time.Since(g.started).Seconds()), "crs": g.policy(),
		"crsBlocked": c.crsBlocked.Load(), "crsObserved": c.crsObserved.Load(),
		"crsChecked": c.crsChecked.Load(), "crsLimited": c.crsLimited.Load(),
		"scannerSignals": c.scannerSignals.Load(), "scannerBans": c.scannerBans.Load(),
		"scannerDenied": c.scannerDenied.Load(), "rateLimited": limited, "rateByGroup": rates,
		"blocked": c.blocked.Load(), "observed": c.observed.Load(), "callbacks": c.callbacks.Load(),
		"header_only": c.headerOnly.Load(), "saturated": c.saturated.Load(),
		"engine_errors": c.engineErrors.Load(), "timeouts": c.timeouts.Load(),
		"bad_requests": c.badRequests.Load(), "upstream_errors": c.upstreamErrors.Load(),
		"client_canceled": c.clientCanceled.Load(),
		"geo":             g.geo.stats(),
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
	g.crs = "http://engine:7423/"
	g.loadPolicy()
	signals := &http.Server{Addr: ":8081", Handler: http.HandlerFunc(g.scanner), ReadHeaderTimeout: 3 * time.Second, IdleTimeout: 30 * time.Second}
	private := &http.Server{Addr: statsAddr, Handler: http.HandlerFunc(g.stats), ReadHeaderTimeout: 3 * time.Second}
	front := &http.Server{
		Addr: ":8080", Handler: g, ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout: 5 * time.Minute, IdleTimeout: 60 * time.Second,
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	exited := make(chan error, 3)
	go g.watchPolicy(ctx)
	go func() { exited <- signals.ListenAndServe() }()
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
		signals.Close()
		private.Close()
	}
}
