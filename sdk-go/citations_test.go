package mirabase

import (
	"context"
	"reflect"
	"strings"
	"testing"
)

// Every retrieval call asks for citation ids that name their source (f1, k1, m1), in a header: a service released
// before this ignores a preference it does not know, and refuses a body field it does not know.
func TestRetrievalAsksForCitationsBySource(t *testing.T) {
	f := newFakeServer(t)
	f.route("POST", "/v2/retrieval/search", jsonReply(200, `{"data":[],"trace_id":"t","partial":false}`))
	f.route("POST", "/v2/retrieval/context", jsonReply(200, `{"pack_id":"pack_1","items":[{"citation_id":"k1","entry_id":"e","text":"x"}]}`))
	f.route("POST", "/v2/retrieval/answer", jsonReply(200, `{"answer":"Friday [f1].","status":"answered","citations":[],"partial":false}`))
	f.route("POST", "/v2/retrieval/context/pack_1/feedback", jsonReply(200, `{"pack_id":"pack_1","recorded":2}`))
	c, _ := newTestClient(t, f)
	ctx := context.Background()

	if _, err := c.Search(ctx, "When?", nil); err != nil {
		t.Fatal(err)
	}
	// The caller's own choice wins; another preference of the caller's is kept.
	if _, err := c.Search(ctx, "When?", nil, WithHeader("prefer", "Citations=sequence")); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Search(ctx, "When?", nil, WithHeader("Prefer", "wait=5")); err != nil {
		t.Fatal(err)
	}
	pack, err := c.Context(ctx, "When?", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Answer(ctx, "When?", nil); err != nil {
		t.Fatal(err)
	}
	stream, err := c.AnswerStream(ctx, "When?", nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = stream.Close()
	if _, err := c.ContextFeedback(ctx, "pack_1", []string{pack.Items[0].CitationID, "c1"}); err != nil {
		t.Fatal(err)
	}

	for path, want := range map[string][]string{
		"/v2/retrieval/search":  {"citations=source", "Citations=sequence", "wait=5, citations=source"},
		"/v2/retrieval/context": {"citations=source"},
		"/v2/retrieval/answer":  {"citations=source", "citations=source"},
	} {
		var got []string
		for _, r := range f.to("POST", path) {
			got = append(got, strings.Join(r.Header.Values("Prefer"), ", "))
			if strings.Contains(string(r.Body), "citations") {
				t.Errorf("%s: the choice is in the body: %s", path, r.Body)
			}
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s: Prefer = %q, want %q", path, got, want)
		}
	}
	if body := string(f.to("POST", "/v2/retrieval/context/pack_1/feedback")[0].Body); !strings.Contains(body, `["k1","c1"]`) {
		t.Errorf("feedback body = %s", body)
	}
}
