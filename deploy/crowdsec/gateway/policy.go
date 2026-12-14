package main

import (
	"context"
	"crypto/sha256"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"time"
)

func (g *gateway) policy() string {
	if v, ok := g.crsMode.Load().(string); ok {
		return v
	}
	return "monitor"
}

func (g *gateway) loadPolicy() {
	g.geo.reload("/etc/sidzen-policy")
	mode := os.Getenv("CRS_MODE")
	if b, err := os.ReadFile("/etc/sidzen-policy/crs-mode"); err == nil {
		mode = strings.TrimSpace(string(b))
	}
	switch mode {
	case "monitor", "canary", "enforce":
		g.crsMode.Store(mode)
	}
}

func (g *gateway) watchPolicy(ctx context.Context) {
	t := time.NewTicker(5 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			g.loadPolicy()
		}
	}
}

func (g *gateway) applyCRS(ip string) bool {
	if g.mode != "enforce" {
		return false
	}
	switch g.policy() {
	case "enforce":
		return true
	case "canary":
		// Stable ~10% cohort across requests, no additional cookie or IP log.
		return sha256.Sum256([]byte(ip))[0] < 26
	}
	return false
}

// Separate internal listener. Caddy supplies only the rule class and verified
// peer address. It never routes a rule hit to the storefront, even on failure.
func (g *gateway) scanner(w http.ResponseWriter, r *http.Request) {
	group := strings.TrimPrefix(r.URL.Path, "/")
	ip, err := netip.ParseAddr(r.Header.Get(clientHeader))
	if err == nil && ip.Zone() == "" && len(r.Header.Values(clientHeader)) == 1 &&
		r.Method == "GET" && (group == "sensitive" || group == "foreign") {
		g.count.scannerSignals.Add(1)
		if g.mode == "enforce" && g.limits.signal(ip.Unmap().String(), group, time.Now()) {
			g.count.scannerBans.Add(1)
		}
	}
	reject(w, http.StatusNotFound)
}

func (g *gateway) throttled(w http.ResponseWriter, r *http.Request) bool {
	category, delay := g.limits.check(r, r.Header.Get(clientHeader), time.Now())
	if delay <= 0 {
		return false
	}
	w.Header().Set("Retry-After", strconv.Itoa(delay))
	if category == "scanner" {
		g.count.scannerDenied.Add(1)
		reject(w, http.StatusForbidden)
	} else {
		for i, limit := range routeLimits {
			if limit.name == category {
				g.count.rates[i].Add(1)
				break
			}
		}
		reject(w, http.StatusTooManyRequests)
	}
	return true
}
