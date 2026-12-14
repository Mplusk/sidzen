package main

import (
	"bytes"
	"encoding/json"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"strings"
)

// Narrow representations of a checkout name in JSON and React FormData.
// Keep field names, duplicate keys and every other byte intact. In particular
// never decode a whole body into a map and re-serialize it for inspection.
var (
	jsonName  = regexp.MustCompile(`("(?:name|recipient)"\s*:\s*")([\p{L} ’-]{2,120})"`)
	formName  = regexp.MustCompile(`(?i)(Content-Disposition: form-data; name="(?:[0-9]+_)?name"\r\n\r\n)([\p{L} ’-]{2,120})\r\n`)
	urlName   = regexp.MustCompile(`(?:^|&)(?:[0-9]+_)?name=[^&]*`)
	humanName = regexp.MustCompile(`^\p{L}+(?:[’ -]\p{L}+)*$`)
)

// Only the CRS inspection copy is adjusted. The first AppSec listener and
// the application receive the original content type and bytes.
func crsBody(r *http.Request, h http.Header, data []byte) []byte {
	kind, _, err := mime.ParseMediaType(h.Get("Content-Type"))
	if err != nil || h.Get("Content-Encoding") != "" || r.Method != "POST" {
		return data
	}
	// Next.js sends JSON action arguments as text/plain. Give CRS the JSON
	// processor for valid payloads instead of disabling rule 920420.
	if kind == "text/plain" && json.Valid(data) {
		kind = "application/json"
		h.Set("Content-Type", kind)
	}
	if strings.TrimSuffix(r.URL.Path, "/") != "/checkout" {
		return data
	}
	// libinjection 942100 misclassifies e.g. О’Коннор. Treat only the
	// typographic apostrophe in an otherwise ordinary name as a hyphen.
	switch kind {
	case "application/json", "multipart/form-data":
		if !bytes.Contains(data, []byte("’")) {
			return data
		}
		field := jsonName
		if kind == "multipart/form-data" {
			field = formName
		}
		return field.ReplaceAllFunc(data, func(match []byte) []byte {
			if humanName.Match(field.FindSubmatch(match)[2]) {
				return bytes.ReplaceAll(match, []byte("’"), []byte("-"))
			}
			return match
		})
	case "application/x-www-form-urlencoded":
		return urlName.ReplaceAllFunc(data, func(match []byte) []byte {
			key, value, _ := strings.Cut(string(match), "=")
			name, err := url.QueryUnescape(value)
			if err == nil && len(name) <= 480 && strings.Contains(name, "’") && humanName.MatchString(name) {
				return []byte(key + "=" + url.QueryEscape(strings.ReplaceAll(name, "’", "-")))
			}
			return match
		})
	}
	return data
}
