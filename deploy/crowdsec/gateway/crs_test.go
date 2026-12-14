package main

import (
	"net/http"
	"strings"
	"testing"
)

func TestInspectionCopy(t *testing.T) {
	for _, test := range []struct {
		path, kind, input, output, media string
	}{
		{"/cart/", "text/plain;charset=UTF-8", `[{"qty":2}]`, `[{"qty":2}]`, "application/json"},
		{"/cart/", "text/plain", "bad json", "bad json", "text/plain"},
		{"/checkout/", "text/plain", `[{"name":"О’Коннор","note":"О’Коннор"}]`, `[{"name":"О-Коннор","note":"О’Коннор"}]`, "application/json"},
		{"/admin/", "application/json", `{"name":"О’Коннор"}`, `{"name":"О’Коннор"}`, "application/json"},
		{"/checkout/", "application/json", `{"name":"О’Коннор 123"}`, `{"name":"О’Коннор 123"}`, "application/json"},
		{"/checkout/", "application/json", `{"name":"О’Коннор","name":"Второе"}`, `{"name":"О-Коннор","name":"Второе"}`, "application/json"},
	} {
		r := request(http.MethodPost, test.path, strings.NewReader(test.input))
		r.Header.Set("Content-Type", test.kind)
		h := r.Header.Clone()
		data := []byte(test.input)
		if string(crsBody(r, h, data)) != test.output || h.Get("Content-Type") != test.media ||
			string(data) != test.input || r.Header.Get("Content-Type") != test.kind {
			t.Fatal("unexpected inspection copy", test.path, test.kind)
		}
	}
}
