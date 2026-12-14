package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"sort"
	"sync/atomic"
	"time"
)

const (
	geoMagic      = "SIDGEO1\n"
	geoHeader     = len(geoMagic) + len("2006-01\n")
	geoRecord     = 16 + 16 + 2 // inclusive first and last address, then country code
	geoMaxRecords = 1_200_000
)

type geoSnapshot struct {
	database                    string
	ranges                      []byte
	policyReady, denyCN, denyUA bool
}

type geoFilter struct {
	active               atomic.Pointer[geoSnapshot]
	lastRead             os.FileInfo // only accessed by the policy watcher
	requests             [26 * 26]atomic.Uint64
	blockedCN, blockedUA atomic.Uint64
}

// The watcher is the only writer. A missing or malformed replacement never
// clears the last working flags or database. No disk or network I/O on visits.
func (f *geoFilter) reload(dir string) {
	var next geoSnapshot
	if prev := f.active.Load(); prev != nil {
		next = *prev
	}
	if file, err := os.Open(filepath.Join(dir, "geo.json")); err == nil {
		data, err := io.ReadAll(io.LimitReader(file, 513))
		file.Close()
		var flags map[string]*bool
		if err == nil && len(data) <= 512 && json.Unmarshal(data, &flags) == nil &&
			len(flags) == 2 && flags["denyCN"] != nil && flags["denyUA"] != nil {
			next.denyCN, next.denyUA = *flags["denyCN"], *flags["denyUA"]
			next.policyReady = true
		}
	}
	f.loadDatabase(filepath.Join(dir, "geo.bin"), &next)
	f.active.Store(&next)
}

func (f *geoFilter) loadDatabase(path string, next *geoSnapshot) {
	file, err := os.Open(path)
	if err != nil {
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return
	}
	if prev := f.lastRead; prev != nil && info.Size() == prev.Size() && info.ModTime().Equal(prev.ModTime()) {
		return
	}
	size := info.Size() - int64(geoHeader)
	if size <= 0 || size > geoMaxRecords*geoRecord || size%geoRecord != 0 {
		return
	}
	var header [geoHeader]byte
	if _, err := io.ReadFull(file, header[:]); err != nil || string(header[:len(geoMagic)]) != geoMagic || header[geoHeader-1] != '\n' {
		return
	}
	release := string(header[len(geoMagic) : geoHeader-1])
	if _, err := time.Parse("2006-01", release); err != nil {
		return
	}
	// Keep the packed bytes. Even during a monthly replacement the gateway
	// need not build a map of hundreds of thousands of ranges.
	data := make([]byte, size)
	if _, err := io.ReadFull(file, data); err != nil {
		return
	}
	f.lastRead = info
	var last []byte
	for i := 0; i < len(data); i += geoRecord {
		start, end := data[i:i+16], data[i+16:i+32]
		if bytes.Compare(start, end) > 0 || bytes.Compare(last, start) >= 0 ||
			data[i+32] < 'A' || data[i+32] > 'Z' || data[i+33] < 'A' || data[i+33] > 'Z' {
			return
		}
		last = end
	}
	next.database, next.ranges = release, data
}

func (s *geoSnapshot) country(ip netip.Addr) string {
	if s == nil || !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return "ZZ"
	}
	addr := ip.As16() // same IPv4-mapped representation as the database
	data := s.ranges
	offset := geoRecord * sort.Search(len(data)/geoRecord, func(i int) bool {
		i *= geoRecord
		return bytes.Compare(data[i+16:i+32], addr[:]) >= 0
	})
	if offset == len(data) || bytes.Compare(data[offset:offset+16], addr[:]) > 0 {
		return "ZZ"
	}
	return string(data[offset+32 : offset+geoRecord])
}

func (f *geoFilter) denied(ip netip.Addr, enforce bool) bool {
	s := f.active.Load()
	code := s.country(ip)
	f.requests[26*int(code[0]-'A')+int(code[1]-'A')].Add(1)
	if !enforce || s == nil || !s.policyReady {
		return false
	}
	switch {
	case code == "CN" && s.denyCN:
		f.blockedCN.Add(1)
	case code == "UA" && s.denyUA:
		f.blockedUA.Add(1)
	default:
		return false
	}
	return true
}

func (f *geoFilter) stats() map[string]any {
	s := f.active.Load()
	if s == nil {
		s = &geoSnapshot{}
	}
	cn, ua := f.blockedCN.Load(), f.blockedUA.Load()
	requests := make(map[string]uint64)
	for i := range f.requests {
		if n := f.requests[i].Load(); n > 0 {
			requests[string([]byte{'A' + byte(i/26), 'A' + byte(i%26)})] = n
		}
	}
	return map[string]any{
		"database": s.database, "policyReady": s.policyReady, "denyCN": s.denyCN, "denyUA": s.denyUA,
		"requestsByCountry": requests, "blocked": cn + ua,
		"blockedByCountry": map[string]uint64{"CN": cn, "UA": ua},
	}
}

func rejectGeo(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusForbidden)
	io.WriteString(w, `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>SIDZEN · Доступ ограничен</title><h1>Доступ ограничен</h1><p>Магазин недоступен для этого региона.</p><a href="https://db-ip.com" rel="noreferrer">IP Geolocation by DB-IP</a></html>`)
}
