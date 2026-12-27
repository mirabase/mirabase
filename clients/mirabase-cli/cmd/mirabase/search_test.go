package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
)

// answering starts a server that hands every request to h, with its JSON body, and returns a client for it. The
// environment points at it too, for tests that start from a command line.
func answering(t *testing.T, h func(w http.ResponseWriter, r *http.Request, body map[string]any)) *api.Client {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if r.Method == http.MethodPost {
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Errorf("%s %s: %v", r.Method, r.URL.Path, err)
			}
		}
		h(w, r, body)
	}))
	t.Cleanup(srv.Close)
	t.Setenv("MIRABASE_API_KEY", "secret-key")
	t.Setenv("MIRABASE_API_URL", srv.URL)
	t.Setenv("MIRABASE_SPACE", "")
	return api.New(srv.URL, "secret-key")
}

func refuse(w http.ResponseWriter, status int, code, extra string) {
	w.WriteHeader(status)
	fmt.Fprintf(w, `{"error":{"code":%q,"status":%d,"message":"refused","request_id":"r1","retryable":false%s}}`, code, status, extra)
}

const evil = `\u001b[2J\u001b]0;owned\u0007 \u009b31m\r\u202e`

// noControls fails when s holds a character that acts on a terminal. Line breaks are the CLI's own.
func noControls(t *testing.T, s string) {
	t.Helper()
	for _, r := range s {
		if r != '\n' && (r < 0x20 || r >= 0x7f && r < 0xa0 || r == 0x202e) {
			t.Fatalf("%U reached the terminal: %q", r, s)
		}
	}
}

func TestSearch(t *testing.T) {
	c := answering(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		if got, _ := json.Marshal(body); string(got) != `{"include":["memory"],"limit":10,"path":"/notes","query":"launch date","space_ids":["s","ext:b"]}` {
			t.Errorf("body %s", got)
		}
		io.WriteString(w, `{"trace_id":"t","partial":true,"pending_processing":{"entries":2},"data":[
			{"entry_id":"e1","version_id":"ver_1","title":"plan.md","path":"/notes/plan.md","text":"# Plan\nWe met on Monday. The launch date is March 3. Bring cake.","score":0.9,"citation_id":"c1","source_type":"file","modified_at":"2026-12-20T23:30:00-05:00","space_name":"Team"},
			{"entry_id":"e3","version_id":"ver_3","title":"We launch on Fridays, and only then, so that…","text":"We launch on Fridays, and only then, so that Lin can watch.","score":0.5,"citation_id":"c3","source_type":"note"},
			{"entry_id":"e2","version_id":"ver_2","title":"Standup","text":"Nothing on topic here, but close in meaning.","score":0.4,"citation_id":"c2","source_type":"note"}]}`)
	})
	o, err := parseSearch([]string{"launch date", "--space", "s, ext:b", "--path", "notes/", "--memory"})
	if err != nil {
		t.Fatal(err)
	}
	var out, errs bytes.Buffer
	if err := runSearch(context.Background(), c, &out, &errs, o); err != nil {
		t.Fatal(err)
	}
	want := `1. /notes/plan.md  version ver_1  2026-12-21  Space Team
   The launch date is March 3. Bring cake.

2. note  version ver_3
   We launch on Fridays, and only then, so that Lin can watch.

3. Standup (note)  version ver_2
   Nothing on topic here, but close in meaning.
`
	if out.String() != want {
		t.Fatalf("got:\n%s\nwant:\n%s", out.String(), want)
	}
	if !strings.Contains(errs.String(), "2 entries are still being processed") || !strings.Contains(errs.String(), "weaker order") {
		t.Fatalf("notes: %s", errs.String())
	}
}

func TestSearchWithoutResults(t *testing.T) {
	c := answering(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		if _, sent := body["space_ids"]; sent {
			t.Errorf("space_ids sent without --space: %v", body)
		}
		io.WriteString(w, `{"trace_id":"t","partial":false,"data":[]}`)
	})
	var out, errs bytes.Buffer
	if err := runSearch(context.Background(), c, &out, &errs, searchOpts{query: "x"}); err != nil || out.Len() != 0 || errs.String() != "no results; --memory searches memories too\n" {
		t.Fatalf("%v %q %q", err, out.String(), errs.String())
	}
	out.Reset()
	if err := runSearch(context.Background(), c, &out, &errs, searchOpts{query: "x", json: true}); err != nil || out.String() != `{"trace_id":"t","partial":false,"data":[]}`+"\n" {
		t.Fatalf("%v %q", err, out.String())
	}
}

type fullDisk struct{}

func (fullDisk) Write([]byte) (int, error) { return 0, errors.New("no space left on device") }

// A result that could not be written is not a success.
func TestWriteErrorsAreReported(t *testing.T) {
	c := answering(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		switch r.URL.Path {
		case "/v2/retrieval/search":
			io.WriteString(w, `{"trace_id":"t","partial":false,"data":[{"entry_id":"e","version_id":"v","title":"t","text":"x","score":1,"citation_id":"c1","source_type":"note"}]}`)
		case "/v2/retrieval/answer":
			io.WriteString(w, answerJSON)
		default:
			w.WriteHeader(201)
			io.WriteString(w, memoryJSON+"}")
		}
	})
	ctx := context.Background()
	for name, run := range map[string]func(w io.Writer) (int, error){
		"search": func(w io.Writer) (int, error) { return 0, runSearch(ctx, c, w, io.Discard, searchOpts{query: "x"}) },
		"ask":    func(w io.Writer) (int, error) { return runAsk(ctx, c, w, io.Discard, askOpts{question: "x"}) },
		"remember": func(w io.Writer) (int, error) {
			return runRemember(ctx, c, w, rememberOpts{text: "x", scope: "account"})
		},
	} {
		if code, err := withOutput(fullDisk{}, run); exitCode(err, code) != 1 || err == nil || !strings.Contains(err.Error(), "no space left") {
			t.Errorf("%s: %d %v", name, code, err)
		}
	}
}

func TestSearchPrintsNoControlCharacters(t *testing.T) {
	c := answering(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		hit := `"entry_id":"e","version_id":"v` + evil + `","title":"t` + evil + `\n2. /fake","text":"word` + evil + ` word","score":1,"citation_id":"c1","source_type":"x` + evil + `","space_name":"n` + evil + `"`
		fmt.Fprintf(w, `{"trace_id":"t","partial":false,"data":[{%s},{%s,"path":"/a%s\nb"},{%s,"url":"https://x/%s"}]}`, hit, hit, evil, hit, evil)
	})
	for _, o := range []searchOpts{{query: "word"}, {query: "word", full: true}, {query: "word", json: true}} {
		var out, errs bytes.Buffer
		if err := runSearch(context.Background(), c, &out, &errs, o); err != nil {
			t.Fatal(err)
		}
		noControls(t, out.String()+errs.String())
		if strings.Contains(out.String(), "\n2. /fake") {
			t.Fatalf("a title started a line of its own:\n%s", out.String())
		}
	}
}

func TestRefusedRequestsSayWhatToDo(t *testing.T) {
	for name, tc := range map[string]struct {
		status      int
		code, extra string
		header      string
		want        string
	}{
		"401": {status: 401, code: "unauthorized", want: "401 unauthorized: refused"},
		"403": {status: 403, code: "forbidden", extra: `,"required_capability":"knowledge:read"`, want: "it lacks knowledge:read"},
		"404": {status: 404, code: "not_found", want: "Space ext:gone was not found, or this key may not use it"},
		"429": {status: 429, code: "rate_limited", header: "90", want: "try again in 1m30s"},
	} {
		t.Run(name, func(t *testing.T) {
			c := answering(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
				if tc.header != "" {
					w.Header().Set("Retry-After", tc.header)
				}
				refuse(w, tc.status, tc.code, tc.extra)
			})
			spaces := []string{"ext:gone"}
			_, askErr := runAsk(context.Background(), c, io.Discard, io.Discard, askOpts{question: "q", spaces: spaces})
			_, rememberErr := runRemember(context.Background(), c, io.Discard, rememberOpts{text: "q", space: spaces[0], scope: "project", kind: "decision"})
			for cmd, err := range map[string]error{
				"search":   runSearch(context.Background(), c, io.Discard, io.Discard, searchOpts{query: "q", spaces: spaces}),
				"ask":      askErr,
				"remember": rememberErr,
			} {
				if err == nil || !strings.Contains(err.Error(), tc.want) || strings.Contains(err.Error(), "secret-key") {
					t.Errorf("%s: %v, want %q", cmd, err, tc.want)
				}
				if got := exitCode(err, 0); got != 1 {
					t.Errorf("%s exits with %d", cmd, got)
				}
			}
		})
	}
}

func TestExcerpt(t *testing.T) {
	filler := strings.Repeat("无关的内容写在这里", 60)
	for _, tc := range []struct{ name, passage, query, want string }{
		{"best sentence", "The date is set. The launch date is 3 March, not 2.5 weeks later. The end.", "Launch date?", "The launch date is 3 March, not 2.5 weeks later."},
		{"chinese", "上周开了会。产品发布日期定在三月三日，由林负责。散会。", "发布日期是哪天", "产品发布日期定在三月三日，由林负责。"},
		{"short chinese", "上周开了会。发布日期已定。详情见附件，请大家查收。", "发布日期", "发布日期已定。详情见附件，请大家查收。"},
		{"heading keeps its text", "# Refund policy\n\nMoney goes back within 14 days of the purchase, to the card that was used.\nMore.", "refund policy", "# Refund policy Money goes back within 14 days of the purchase, to the card that was used."},
		{"sentence before heading", "# Launch plan\nWe met on Monday.\nThe launch is on 3 March 2027, in Oslo.", "launch", "The launch is on 3 March 2027, in Oslo."},
		{"no word in common", "First sentence of the passage, long enough to stand alone. Second.", "zebra", "First sentence of the passage, long enough to stand alone."},
		{"empty", " \n ", "x", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := excerpt(tc.passage, tc.query); got != tc.want {
				t.Fatalf("got  %q\nwant %q", got, tc.want)
			}
		})
	}
	got := excerpt(filler+"发布日期"+filler, "发布日期")
	if n := utf8.RuneCountInString(got); n != excerptChars+2 || !strings.HasPrefix(got, "…") || !strings.HasSuffix(got, "…") || !strings.Contains(got, "发布日期") {
		t.Fatalf("%d characters: %s", n, got)
	}
	// The cut does not separate a mark or a joined emoji from what it belongs to.
	for pad := range 6 {
		got := excerpt(strings.Repeat("x", excerptChars-4+pad)+strings.Repeat("e\u0301👩\u200d💻", 20), "zzz")
		tail := strings.TrimSuffix(got, "…")
		if strings.HasSuffix(tail, "\u200d") || strings.HasSuffix(tail, "e") || strings.HasSuffix(tail, "👩") {
			t.Fatalf("cut inside a character: %q", got[len(got)-20:])
		}
	}
}
