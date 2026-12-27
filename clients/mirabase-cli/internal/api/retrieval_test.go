package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func serve(t *testing.T, h http.HandlerFunc) *Client {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	return New(srv.URL, "k")
}

func sse(w http.ResponseWriter, events ...string) {
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	for _, e := range events {
		io.WriteString(w, e)
	}
}

const finalAnswer = `{"status":"answered","answer":"On Friday [c2].","citations":[{"citation_id":"c2","entry_id":"e","version_id":"v","title":"plan.md","source":"file","text":"We ship on Friday.","path":"/plan.md"}],"evidence_count":3,"pack_id":"p","partial":false,"route":{},"new_field":1}`

func TestSearchIsRetriedAndKeepsUnknownFields(t *testing.T) {
	calls := 0
	c := serve(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Idempotency-Key") != "id" {
			t.Errorf("Idempotency-Key %q: a search that is tried again would be charged twice", r.Header.Get("Idempotency-Key"))
		}
		if calls++; calls == 1 {
			w.WriteHeader(503)
			return
		}
		body, _ := io.ReadAll(r.Body)
		if got, want := string(body), `{"query":"q","space_ids":["s"],"limit":3}`; got != want || r.URL.Path != "/v2/retrieval/search" {
			t.Errorf("%s %s, want %s", r.URL.Path, got, want)
		}
		io.WriteString(w, `{"data":[{"entry_id":"e","version_id":"v","title":"t","text":"x","score":0.5,"citation_id":"c1","source_type":"file"}],"partial":true,"trace_id":"t1","pending_processing":{"entries":4},"later":true}`)
	})
	res, err := c.Search(context.Background(), SearchRequest{Query: "q", SpaceIDs: []string{"s"}, Limit: 3}, "id")
	if err != nil {
		t.Fatal(err)
	}
	if calls != 2 || len(res.Data) != 1 || res.Data[0].Score != 0.5 || !res.Partial || res.PendingProcessing.Entries != 4 || !strings.Contains(string(res.Raw), `"later":true`) {
		t.Fatalf("%d calls, %+v", calls, res)
	}
}

func TestAskReadsTheStream(t *testing.T) {
	c := serve(t, func(w http.ResponseWriter, r *http.Request) {
		var in map[string]any
		json.NewDecoder(r.Body).Decode(&in)
		if in["stream"] != true || in["question"] != "when" {
			t.Errorf("body %v", in)
		}
		sse(w, ": hb\n\n", "id: 1\nevent: start\ndata: {\"evidence_count\":3}\n\n",
			"event: delta\r\ndata: {\"text\":\"On \"}\r\n\r\n", "event: later\ndata: {}\n\n",
			"event: delta\ndata: {\"text\":\"Monday\"}\n\n", "event: replace\ndata: {}\n\n",
			"event: final\ndata: "+strings.TrimSuffix(finalAnswer, "}")+`,"pad":"`+strings.Repeat("x", 10_000)+"\"}\n\n")
	})
	var got string
	answer, raw, err := c.Ask(context.Background(), AnswerRequest{Question: "when"}, AnswerEvents{
		Delta: func(s string) { got += s }, Replace: func() { got += "|" },
	})
	if err != nil || got != "On Monday|" || answer.Answer != "On Friday [c2]." || answer.Citations[0].Path != "/plan.md" || !strings.Contains(string(raw), `"new_field":1`) {
		t.Fatalf("%v %q %+v", err, got, answer)
	}
}

func TestAskReadsAPlainJSONAnswer(t *testing.T) {
	c := serve(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, finalAnswer)
	})
	answer, _, err := c.Ask(context.Background(), AnswerRequest{Question: "when"}, AnswerEvents{})
	if err != nil || answer.Status != "answered" {
		t.Fatalf("%v %+v", err, answer)
	}
}

func TestAskFailures(t *testing.T) {
	for name, tc := range map[string]struct {
		h    http.HandlerFunc
		want string
	}{
		"error event": {func(w http.ResponseWriter, r *http.Request) {
			sse(w, "event: error\ndata: {\"error\":{\"code\":\"model_failed\",\"status\":502,\"message\":\"no\",\"request_id\":\"r1\"}}\n\n")
		}, "502 model_failed: no (request r1)"},
		"cut off": {func(w http.ResponseWriter, r *http.Request) {
			sse(w, "event: delta\ndata: {\"text\":\"On\"}\n\n", "event: final\ndata: {")
		}, "the connection ended before the answer was complete"},
		"not json": {func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "<html>") }, "could not be read"},
		"busy": {func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(503)
			io.WriteString(w, `{"error":{"code":"answer_unavailable","message":"later","retryable":true}}`)
		}, "503 answer_unavailable"},
	} {
		t.Run(name, func(t *testing.T) {
			calls := 0
			c := serve(t, func(w http.ResponseWriter, r *http.Request) { calls++; tc.h(w, r) })
			_, _, err := c.Ask(context.Background(), AnswerRequest{Question: "q"}, AnswerEvents{})
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("%v, want %q", err, tc.want)
			}
			if calls != 1 {
				t.Fatalf("a question was sent %d times", calls)
			}
		})
	}
}

func TestAskGivesUpOnASilentStream(t *testing.T) {
	c := serve(t, func(w http.ResponseWriter, r *http.Request) {
		sse(w, "event: start\ndata: {}\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	})
	_, _, err := c.ask(context.Background(), AnswerRequest{Question: "q"}, AnswerEvents{}, 50*time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "sent nothing for 50ms") {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, _, err := c.Ask(ctx, AnswerRequest{Question: "q"}, AnswerEvents{}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
}

// A slow reader is not a silent server: a terminal paused with Ctrl-S holds up the output, not the connection.
func TestAskWaitsForASlowTerminal(t *testing.T) {
	c := serve(t, func(w http.ResponseWriter, r *http.Request) {
		sse(w, "event: delta\ndata: {\"text\":\"On\"}\n\n")
		w.(http.Flusher).Flush()
		time.Sleep(150 * time.Millisecond)
		sse(w, "event: final\ndata: "+finalAnswer+"\n\n")
	})
	_, _, err := c.ask(context.Background(), AnswerRequest{Question: "q"}, AnswerEvents{
		Delta: func(string) { time.Sleep(500 * time.Millisecond) },
	}, 300*time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
}

// A server that starts a response and then stops does not hold a command forever.
func TestASilentResponseEnds(t *testing.T) {
	defer func(d time.Duration) { bodyIdle = d }(bodyIdle)
	bodyIdle = 50 * time.Millisecond
	c := serve(t, func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{"data":[`)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, searchErr := c.Search(ctx, SearchRequest{Query: "q"}, "id")
	_, _, _, createErr := c.CreateMemory(ctx, CreateMemoryRequest{}, "id")
	_, _, proposeErr := c.ProposeMemory(ctx, "s", "x", "id")
	for name, err := range map[string]error{"search": searchErr, "create": createErr, "propose": proposeErr} {
		if err == nil || !strings.Contains(err.Error(), "sent nothing for 50ms") {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestErrorTextHasNoControlCharacters(t *testing.T) {
	c := serve(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(422)
		fmt.Fprint(w, `{"error":{"code":"validation_error","message":"bad \u001b[2Jname\nmirabase: ok","request_id":"r"}}`)
	})
	_, err := c.Search(context.Background(), SearchRequest{Query: "q"}, "id")
	if err == nil || strings.ContainsAny(err.Error(), "\x1b\n") {
		t.Fatalf("%q", err)
	}
}
