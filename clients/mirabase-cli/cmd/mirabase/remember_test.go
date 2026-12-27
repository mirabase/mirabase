package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

const memoryJSON = `{"id":"mem_1","space_id":"sp_1","scope":"project","kind":"decision","status":"confirmed","text":"We ship on Fridays.","pinned":false,"created_at":"2026-12-27T00:00:00Z","updated_at":"2026-12-27T00:00:00Z"`

func remember(t *testing.T, o rememberOpts, h func(w http.ResponseWriter, r *http.Request, body map[string]any)) (int, string, error) {
	t.Helper()
	c := answering(t, func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		if r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v2/spaces/") {
			io.WriteString(w, `{"id":"sp_1","external_id":"team","name":"Team"}`)
			return
		}
		h(w, r, body)
	})
	if o.text == "" {
		o = rememberOpts{text: "We ship on Fridays.", space: "default", scope: "project", kind: "decision", json: o.json}
	}
	var out bytes.Buffer
	code, err := runRemember(context.Background(), c, &out, o)
	noControls(t, out.String())
	return code, out.String(), err
}

func TestRememberSaysWhereItWasStored(t *testing.T) {
	h := func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		if got, _ := json.Marshal(body); r.URL.Path != "/v2/memories" || string(got) != `{"kind":"decision","scope":"project","space_id":"default","text":"We ship on Fridays."}` {
			t.Errorf("%s %s", r.URL.Path, got)
		}
		if !strings.HasPrefix(r.Header.Get("Idempotency-Key"), "mb-memory-") {
			t.Errorf("Idempotency-Key %q", r.Header.Get("Idempotency-Key"))
		}
		w.WriteHeader(201)
		io.WriteString(w, memoryJSON+`,"similar":[{"id":"mem_0","text":"We ship on `+evil+`Thursdays.","author":"Lin","created_at":"2026-12-01T00:00:00Z"}]}`)
	}
	code, out, err := remember(t, rememberOpts{}, h)
	if err != nil || code != 0 {
		t.Fatal(code, err)
	}
	for _, want := range []string{
		"remembered in Space Team (ext:team): We ship on Fridays.\nmemory mem_1, decision\n",
		"similar memories:\n   mem_0  2026-12-01  Lin\n",
		"POST /v2/memories/mem_1/undo, with a key that has memory:confirm",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("lacks %q:\n%s", want, out)
		}
	}
	code, out, err = remember(t, rememberOpts{json: true}, h)
	var got struct {
		Status string
		Memory struct{ ID string }
	}
	if json.Unmarshal([]byte(out), &got) != nil || err != nil || code != 0 || got.Status != "stored" || got.Memory.ID != "mem_1" {
		t.Fatalf("%d %v %s", code, err, out)
	}
}

func TestRememberTwice(t *testing.T) {
	code, out, err := remember(t, rememberOpts{}, func(w http.ResponseWriter, r *http.Request, _ map[string]any) { io.WriteString(w, memoryJSON+"}") })
	if err != nil || code != 0 || !strings.HasPrefix(out, "already remembered in Space Team (ext:team)") || !strings.Contains(out, "Nothing was added.") {
		t.Fatalf("%d %v %s", code, err, out)
	}
}

// A key that may only propose sends the sentence as a note; what is printed follows the receipt.
func TestRememberWithAKeyThatMayOnlyPropose(t *testing.T) {
	for name, tc := range map[string]struct {
		code, extra, receipt string
		status               string
		exit                 int
		want                 []string
		not                  string
	}{
		"proposal mode, distilled": {
			code: "proposal_required", receipt: `"memory_status":"candidate","memory":{"state":"ready","count":1},"memory_changes":[{"event":"added","id":"e:1","kind":"decision","text":"Ships on Fridays.","status":"candidate"}]`,
			status: "waiting_for_approval", want: []string{"waiting for approval in Space Team (ext:team): We ship on Fridays.", "confirms it on the Memory page", "memory e:1, decision (candidate): Ships on Fridays."},
		},
		"no memory:confirm, still being read": {
			code: "forbidden", extra: `,"required_capability":"memory:confirm"`, receipt: `"memory_status":"candidate","memory":{"state":"pending"}`,
			status: "waiting_for_approval", want: []string{"waiting for approval", "note ent_1. The server is still reading it"},
		},
		"no model": {
			code: "proposal_required", receipt: `"memory_status":"candidate","memory":{"state":"skipped","reason":"distill_unavailable"}`,
			status: "note_only", exit: 3, want: []string{"stored as a note in Space Team (ext:team), not as a memory", "makes no memories from notes"},
		},
		"already confirmed": {
			code: "proposal_required", receipt: `"memory_status":"candidate","memory":{"state":"ready","count":1},"memory_changes":[{"event":"unchanged","id":"e:0","kind":"decision","text":"We ship on Fridays.","status":"confirmed"}]`,
			status: "already_stored", want: []string{"already remembered in Space Team (ext:team): We ship on Fridays.", "memory e:0, decision (confirmed)"}, not: "waiting for approval",
		},
		"one confirmed, one new": {
			code: "proposal_required", receipt: `"memory_status":"candidate","memory":{"state":"ready","count":2},"memory_changes":[{"event":"unchanged","id":"e:0","kind":"decision","text":"a","status":"confirmed"},{"event":"added","id":"e:1","kind":"decision","text":"b","status":"candidate"}]`,
			status: "waiting_for_approval", want: []string{"waiting for approval"},
		},
		"credentials": {
			code: "proposal_required", receipt: `"memory_status":"candidate","memory":{"state":"pending"},"secrets_redacted":1`,
			status: "waiting_for_approval", want: []string{"looks like a password or a key was left out"},
		},
		"nothing found": {
			code: "proposal_required", receipt: `"memory_status":"candidate","memory":{"state":"ready","count":0},"memory_changes":[]`,
			status: "note_only", exit: 3, want: []string{"found nothing in it to remember"},
		},
	} {
		h := func(w http.ResponseWriter, r *http.Request, body map[string]any) {
			if r.URL.Path == "/v2/memories" {
				refuse(w, 403, tc.code, tc.extra)
				return
			}
			session, _ := body["session_id"].(string)
			if r.URL.Path != "/v2/spaces/default/ingest" || body["kind"] != "conversation" || body["redact_secrets"] != true ||
				!strings.HasPrefix(session, "mira_save:memory:") || r.Header.Get("Prefer") != "wait=10; for=memories" {
				t.Errorf("%s: %s %v", name, r.URL.Path, body)
			}
			w.WriteHeader(202)
			io.WriteString(w, `{"entry_id":"ent_1","version_id":"v","job_id":"j","knowledge":{"state":"searchable"},`+tc.receipt+`}`)
		}
		t.Run(name, func(t *testing.T) {
			code, out, err := remember(t, rememberOpts{}, h)
			if err != nil || code != tc.exit {
				t.Fatal(code, err)
			}
			for _, want := range tc.want {
				if !strings.Contains(out, want) {
					t.Errorf("lacks %q:\n%s", want, out)
				}
			}
			if tc.not != "" && strings.Contains(out, tc.not) {
				t.Errorf("has %q:\n%s", tc.not, out)
			}
			if _, out, _ := remember(t, rememberOpts{json: true}, h); !strings.HasPrefix(out, `{"status":"`+tc.status+`","receipt":{"entry_id"`) {
				t.Errorf("--json: %s", out)
			}
		})
	}
}

// The name of the Space is a courtesy: a server that is slow to give it does not hold back what was stored.
func TestRememberDoesNotWaitForTheNameOfTheSpace(t *testing.T) {
	defer func(d time.Duration) { nameWait = d }(nameWait)
	nameWait = 50 * time.Millisecond
	c := answering(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		if r.Method == http.MethodGet {
			<-r.Context().Done()
			return
		}
		w.WriteHeader(201)
		io.WriteString(w, memoryJSON+"}")
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var out bytes.Buffer
	code, err := runRemember(ctx, c, &out, rememberOpts{text: "x", space: "default", scope: "project", kind: "decision"})
	if ctx.Err() != nil || err != nil || code != 0 || !strings.HasPrefix(out.String(), "remembered in Space default: ") {
		t.Fatalf("%v %d %v %s", ctx.Err(), code, err, out.String())
	}
}

// Other refusals are not a reason to store a note.
func TestRememberRefused(t *testing.T) {
	for name, o := range map[string]rememberOpts{
		"no write": {text: "x", space: "default", scope: "project", kind: "decision"},
		"account":  {text: "x", scope: "account", kind: "fact"},
	} {
		capability := map[string]string{"no write": "knowledge:write", "account": "memory:confirm"}[name]
		code, _, err := remember(t, o, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
			if r.URL.Path != "/v2/memories" {
				t.Errorf("%s: %s was called", name, r.URL.Path)
			}
			refuse(w, 403, "forbidden", `,"required_capability":"`+capability+`"`)
		})
		if code != 1 || err == nil || !strings.Contains(err.Error(), "it lacks "+capability) {
			t.Errorf("%s: %d %v", name, code, err)
		}
	}
}

func TestParseRemember(t *testing.T) {
	t.Setenv("MIRABASE_SPACE", "env")
	o, err := parseRemember([]string{"-", "--kind", "progress"}, strings.NewReader("  第一句话。\n"))
	if err != nil || o.text != "第一句话。" || o.space != "env" || o.kind != "progress" || o.scope != "project" {
		t.Fatalf("%v %+v", err, o)
	}
	// MIRABASE_SPACE does not get in the way of an account memory, whose default kind differs.
	if o, err = parseRemember([]string{"I live in Oslo.", "--scope", "account"}, nil); err != nil || o.space != "" || o.kind != "fact" {
		t.Fatalf("%v %+v", err, o)
	}
	if _, err = parseRemember([]string{"-"}, strings.NewReader(strings.Repeat("字", 2000)+"\n")); err != nil {
		t.Fatal(err)
	}
	for name, args := range map[string][]string{
		"long stdin": {"-"}, "long": {strings.Repeat("字", 2001)}, "not text": {"\xff"},
	} {
		if _, err := parseRemember(args, strings.NewReader(strings.Repeat("字", 9000))); exitCode(err, 0) != 2 {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := parseRemember([]string{"-"}, strings.NewReader(" \n")); err == nil || !strings.Contains(err.Error(), "standard input was empty") {
		t.Fatal(err)
	}
}
