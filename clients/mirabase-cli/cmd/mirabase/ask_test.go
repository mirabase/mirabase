package main

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
)

const answerJSON = `{"status":"answered","answer":"On Friday [c2].\nLin decides [c5].","citations":[
 {"citation_id":"c2","entry_id":"e","version_id":"ver_2","title":"plan.md","source":"file","path":"/plan.md","text":"Intro. We ship on Friday, as we have done since the spring.","modified_at":"2026-12-01T00:00:00Z"},
 {"citation_id":"c5","entry_id":"f","version_id":"ver_5","title":"Roles","source":"web","url":"https://example.com/roles","text":"Lin decides."}],
 "evidence_count":3,"pack_id":"p","partial":false,"route":{}}`

const answerText = `On Friday [c2].
Lin decides [c5].

Sources:
[c2] /plan.md  version ver_2  2026-12-01
   We ship on Friday, as we have done since the spring.
[c5] https://example.com/roles  version ver_5
   Lin decides.
`

func stream(w http.ResponseWriter, events ...string) {
	w.Header().Set("Content-Type", "text/event-stream")
	for i := 0; i < len(events); i += 2 {
		io.WriteString(w, "event: "+events[i]+"\ndata: "+strings.ReplaceAll(events[i+1], "\n", "")+"\n\n")
	}
}

func ask(t *testing.T, o askOpts, events ...string) (code int, out, errs string, err error) {
	t.Helper()
	c := answering(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) { stream(w, events...) })
	var o1, o2 bytes.Buffer
	o.question = "When do we ship?"
	code, err = runAsk(context.Background(), c, &o1, &o2, o)
	return code, o1.String(), o2.String(), err
}

func TestAskPrintsTheAnswerWithItsSources(t *testing.T) {
	events := []string{"start", "{}", "delta", `{"text":"On Friday [c"}`, "delta", `{"text":"2].\nLin decides [c5]."}`, "final", answerJSON}
	for name, live := range map[string]bool{"terminal": true, "pipe": false} {
		if code, out, errs, err := ask(t, askOpts{live: live}, events...); err != nil || code != 0 || out != answerText || errs != "" {
			t.Errorf("%s: %d %v %q\n%s", name, code, err, errs, out)
		}
	}
	code, out, _, err := ask(t, askOpts{json: true}, events...)
	if err != nil || code != 0 || strings.Count(out, "\n") != 1 || !strings.HasPrefix(out, `{"status":"answered"`) || !strings.Contains(out, `"route":{}`) {
		t.Fatalf("%d %v %s", code, err, out)
	}
}

func TestAskWithdrawsTextThatWasReplaced(t *testing.T) {
	events := []string{"delta", `{"text":"On Monday."}`, "replace", "{}", "final", answerJSON}
	_, out, _, err := ask(t, askOpts{live: true}, events...)
	if err != nil || out != "On Monday.\n\nThe text above was withdrawn. The answer is:\n\n"+answerText {
		t.Fatalf("%v\n%s", err, out)
	}
	// A pipe never sees the text that does not count.
	if _, out, _, _ := ask(t, askOpts{}, events...); out != answerText {
		t.Fatalf("%s", out)
	}
}

func TestAskWithoutAnAnswer(t *testing.T) {
	final := `{"status":"abstained","answer":"","reason":"no_evidence","citations":[],"evidence_count":0,"pack_id":"p","partial":false,"route":{},"pending_processing":{"entries":1}}`
	code, out, errs, err := ask(t, askOpts{}, "final", final)
	if err != nil || code != 3 || out != "" || errs != "no answer: nothing here is about this question\nnote: 1 entry is still being processed and may be missing here\n" {
		t.Fatalf("%d %v %q %q", code, err, out, errs)
	}
	if code, out, _, err := ask(t, askOpts{json: true}, "final", final); err != nil || code != 3 || !strings.Contains(out, `"status":"abstained"`) {
		t.Fatalf("%d %v %q", code, err, out)
	}
	late := strings.Replace(final, "no_evidence", "deadline_exceeded", 1)
	if code, out, errs, _ := ask(t, askOpts{live: true}, "delta", `{"text":"On"}`, "replace", "{}", "final", late); code != 1 || !strings.HasSuffix(out, "The text above was withdrawn.\n") || !strings.Contains(errs, "did not finish in time") {
		t.Fatalf("%d %q %q", code, out, errs)
	}
}

func TestAskWithoutAModel(t *testing.T) {
	c := answering(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		refuse(w, 503, "answer_not_configured", "")
	})
	code, err := runAsk(context.Background(), c, io.Discard, io.Discard, askOpts{question: "q"})
	if code != 1 || err == nil {
		t.Fatal(code, err)
	}
	for _, want := range []string{"has no model to answer with", "./scripts/setup-models.sh", "mirabase search works without a model"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("%q lacks %q", err, want)
		}
	}
}

// An escape sequence may be split over two pieces of the stream, and still must not reach the terminal.
func TestAskPrintsNoControlCharacters(t *testing.T) {
	final := `{"status":"answered","answer":"a` + evil + `","citations":[{"citation_id":"c1` + evil + `","entry_id":"e","version_id":"v","title":"t` + evil + `","source":"note","text":"x` + evil + `"}],"evidence_count":1,"pack_id":"p","partial":false,"route":{}}`
	for _, o := range []askOpts{{live: true}, {}, {json: true}} {
		_, out, errs, err := ask(t, o, "delta", `{"text":"a\u001b"}`, "delta", `{"text":"[31m`+evil+`"}`, "final", final)
		if err != nil {
			t.Fatal(err)
		}
		noControls(t, out+errs)
	}
	_, out, errs, err := ask(t, askOpts{live: true}, "delta", `{"text":"half"}`, "error", `{"error":{"code":"model_failed","status":502,"message":"x`+evil+`","request_id":"r"}}`)
	if err == nil || out != "half\n" {
		t.Fatalf("%v %q", err, out)
	}
	noControls(t, out+errs+err.Error())
}
