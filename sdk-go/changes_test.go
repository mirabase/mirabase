package mirabase

import (
	"context"
	"errors"
	"math"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"
)

func feedJSON(cursor string, hasMore bool, seqs ...string) string {
	changes := make([]string, len(seqs))
	for i, seq := range seqs {
		changes[i] = `{"seq":` + seq + `,"op":"update","entry_id":"ent_` + seq + `","path":"/n` + seq + `.md","created_at":"2026-12-22T10:00:00Z"}`
	}
	more := "false"
	if hasMore {
		more = "true"
	}
	return `{"data":[` + strings.Join(changes, ",") + `],"cursor":"` + cursor + `","has_more":` + more + `}`
}

func TestChangesListSendsCursorAndFilters(t *testing.T) {
	f := newFakeServer(t)
	f.route("GET", "/v2/spaces/spc_1/changes", jsonReply(200, `{"data":[{"seq":7,"op":"create","entry_id":"ent_1","path":"/plan.md","version_id":"ver_1","actor_principal_id":"prn_1","actor_display_name":"Planner","written_by":{"writer_name":"ci key","connection_id":"con_1"},"created_at":"2026-12-22T10:00:00Z"}],"cursor":"cur_8","has_more":true}`))
	c, _ := newTestClient(t, f, WithSpace("spc_1"))
	feed, err := c.Changes.List(context.Background(), &ChangesListParams{
		Cursor: "cur_7", WaitSeconds: 5, Limit: 10, ActorID: "prn_1", ExcludeActor: "me", SessionID: "chat-1", ConnectionID: "con_1",
		Ops: []string{"create", "update"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if feed.Cursor != "cur_8" || !feed.HasMore || len(feed.Data) != 1 {
		t.Fatalf("%+v", feed)
	}
	ch := feed.Data[0]
	if ch.Seq != 7 || ch.Op != "create" || ch.Path != "/plan.md" || ch.ActorDisplayName == nil || *ch.ActorDisplayName != "Planner" ||
		ch.WrittenBy == nil || ch.WrittenBy.ConnectionID != "con_1" || !ch.CreatedAt.Equal(time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)) {
		t.Fatalf("%+v", ch)
	}
	q := f.requests[0].Query
	want := map[string]string{"cursor": "cur_7", "wait": "5", "limit": "10", "actor_id": "prn_1", "exclude_actor": "me", "session_id": "chat-1", "connection_id": "con_1", "ops": "create,update"}
	for k, v := range want {
		if strings.Join(q[k], ",") != v {
			t.Fatalf("%s = %v in %v", k, q[k], q)
		}
	}
	if len(q) != len(want) {
		t.Fatalf("query %v", q)
	}
	if _, err := c.Changes.List(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	if q := f.requests[1].Query; len(q) != 0 {
		t.Fatalf("nil params sent %v", q)
	}
}

func TestChangesWatchKeepsOpsAfterReconnectAndDeliversForgetWithoutID(t *testing.T) {
	f := newFakeServer(t)
	path := "/v2/spaces/spc_1/changes"
	f.queue("GET", path, jsonReply(200, feedJSON("cur_6", false)))
	f.queue("GET", path, apiError(503, "unavailable", ""))
	f.queue("GET", path, jsonReply(200, `{"data":[{"seq":7,"op":"memory_forgotten","entry_id":"ent_7","event_id":"evt_7","memory_ref":"ref_1","created_at":"2026-12-22T10:00:00Z"}],"cursor":"cur_7","has_more":false}`))
	c, _ := newTestClient(t, f, WithSpace("spc_1"))
	ops := []string{"processed", "memory_forgotten"}
	stream := c.Changes.Watch(&ChangesListParams{Ops: ops, ExcludeActor: "me"})
	ops[1] = "update"
	var got Change
	for change, err := range stream.All(context.Background()) {
		if err != nil {
			t.Fatal(err)
		}
		got = change
		break
	}
	if got.Op != "memory_forgotten" || got.MemoryRef != "ref_1" || got.MemoryID != "" {
		t.Fatalf("change %+v", got)
	}
	if len(f.requests) != 3 {
		t.Fatalf("%d requests", len(f.requests))
	}
	for i, cursor := range []string{"", "cur_6", "cur_6"} {
		q := f.requests[i].Query
		if !slices.Equal(q["ops"], []string{"processed,memory_forgotten"}) ||
			strings.Join(q["cursor"], ",") != cursor || strings.Join(q["exclude_actor"], ",") != "me" {
			t.Fatalf("request %d query %v", i, q)
		}
	}
}

func TestChangesWatchSendsEmptyOpsAndStopsOn422(t *testing.T) {
	f := newFakeServer(t)
	f.route("GET", "/v2/spaces/spc_1/changes", apiError(422, "validation_error", ""))
	c, _ := newTestClient(t, f, WithSpace("spc_1"))
	var last error
	for _, err := range c.Changes.Watch(&ChangesListParams{Ops: []string{}}).All(context.Background()) {
		last = err
	}
	var apiErr *Error
	if !errors.As(last, &apiErr) || apiErr.Status != 422 || len(f.requests) != 1 || !slices.Equal(f.requests[0].Query["ops"], []string{""}) {
		t.Fatalf("last %v, requests %+v", last, f.requests)
	}
}

func TestChangesWatchFollowsReconnectsAndSkipsRepeats(t *testing.T) {
	f := newFakeServer(t)
	path := "/v2/spaces/spc_1/changes"
	f.queue("GET", path, apiError(503, "unavailable", ""))
	f.queue("GET", path, jsonReply(200, feedJSON("cur_2", true, "1", "2")))
	f.queue("GET", path, apiError(503, "unavailable", ""))
	f.queue("GET", path, apiError(503, "unavailable", ""))
	f.queue("GET", path, apiError(503, "unavailable", ""))
	f.queue("GET", path, apiError(429, CodeRateLimited, "", "Retry-After", "2"))
	f.queue("GET", path, jsonReply(200, feedJSON("cur_3", false, "2", "3")))
	f.queue("GET", path, apiError(410, "cursor_expired", ""))
	// The client's own retries must not run under the loop: they would restart the backoff and lose the count.
	c, sleeps := newTestClient(t, f, WithSpace("spc_1"), WithMaxRetries(1))
	stream := c.Changes.Watch(&ChangesListParams{ExcludeActor: "me"})
	var seqs []int64
	var last error
	for change, err := range stream.All(context.Background()) {
		if err != nil {
			last = err
			break
		}
		seqs = append(seqs, change.Seq)
	}
	if len(seqs) != 3 || seqs[0] != 1 || seqs[1] != 2 || seqs[2] != 3 {
		t.Fatalf("seqs %v", seqs)
	}
	var apiErr *Error
	if !errors.As(last, &apiErr) || apiErr.Status != 410 || apiErr.Code != "cursor_expired" {
		t.Fatalf("last %v", last)
	}
	if stream.Cursor() != "cur_3" {
		t.Fatalf("cursor %q", stream.Cursor())
	}
	if len(f.requests) != 8 {
		t.Fatalf("%d requests", len(f.requests))
	}
	for i, cursor := range []string{"", "", "cur_2", "cur_2", "cur_2", "cur_2", "cur_2", "cur_3"} {
		q := f.requests[i].Query
		// Without a cursor the stream does not wait: it pins one first.
		wait := "30"
		if cursor == "" {
			wait = ""
		}
		if strings.Join(q["cursor"], ",") != cursor || strings.Join(q["wait"], ",") != wait || strings.Join(q["exclude_actor"], ",") != "me" {
			t.Fatalf("request %d query %v", i, q)
		}
	}
	// A backoff that grows with each failure in a row and starts again after a page; for the 429 it comes on top of the
	// Retry-After of 2 s.
	want := []time.Duration{500 * time.Millisecond, 500 * time.Millisecond, time.Second, 2 * time.Second, 6 * time.Second}
	if len(*sleeps) != len(want) {
		t.Fatalf("sleeps %v", *sleeps)
	}
	for i := range want {
		if (*sleeps)[i] != want[i] {
			t.Fatalf("sleeps %v", *sleeps)
		}
	}
}

// A Retry-After too long for a Duration is read as the longest one; the backoff on top must not turn it into no wait.
func TestChangesWatchNeverShortensALongRetryAfter(t *testing.T) {
	f := newFakeServer(t)
	path := "/v2/spaces/spc_1/changes"
	f.queue("GET", path, apiError(429, CodeRateLimited, "", "Retry-After", "9999999999999"))
	f.queue("GET", path, apiError(410, "cursor_expired", ""))
	c, sleeps := newTestClient(t, f, WithSpace("spc_1"))
	for range c.Changes.Watch(nil).All(context.Background()) {
		break
	}
	if len(*sleeps) != 1 || (*sleeps)[0] != time.Duration(math.MaxInt64) {
		t.Fatalf("sleeps %v", *sleeps)
	}
}

func TestChangesWatchStopsWhenTheLoopBreaksOrCtxEnds(t *testing.T) {
	f := newFakeServer(t)
	f.route("GET", "/v2/spaces/spc_1/changes", jsonReply(200, feedJSON("cur_2", true, "1", "2")))
	c, _ := newTestClient(t, f, WithSpace("spc_1"))
	stream := c.Changes.Watch(&ChangesListParams{Cursor: "cur_0", WaitSeconds: 5})
	for range stream.All(context.Background()) {
		break
	}
	// The page was not finished, so the cursor stays where a resume repeats it.
	if len(f.requests) != 1 || stream.Cursor() != "cur_0" || strings.Join(f.requests[0].Query["wait"], ",") != "5" {
		t.Fatalf("%d requests, cursor %q, query %v", len(f.requests), stream.Cursor(), f.requests[0].Query)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n := 0
	for _, err := range stream.All(ctx) {
		if err != nil {
			t.Fatal(err)
		}
		if n++; n == 2 {
			cancel()
		}
	}
	if n != 2 || len(f.requests) != 2 || stream.Cursor() != "cur_2" {
		t.Fatalf("%d changes, %d requests, cursor %q", n, len(f.requests), stream.Cursor())
	}
}

func TestChangesWatchCancelKeepsLastFullyDeliveredCursor(t *testing.T) {
	for _, tc := range []struct {
		after  int64
		want   []int64
		cursor string
	}{
		{1, []int64{1}, "cur_0"},
		{2, []int64{1, 2}, "cur_2"},
	} {
		t.Run(tc.cursor, func(t *testing.T) {
			f := newFakeServer(t)
			f.queue("GET", "/v2/spaces/spc_1/changes", jsonReply(200, feedJSON("cur_2", false, "1", "2")))
			c, _ := newTestClient(t, f, WithSpace("spc_1"))
			stream := c.Changes.Watch(&ChangesListParams{Cursor: "cur_0", Ops: []string{"update"}})
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var seqs []int64
			for change, err := range stream.All(ctx) {
				if err != nil {
					t.Fatal(err)
				}
				seqs = append(seqs, change.Seq)
				if change.Seq == tc.after {
					cancel()
				}
			}
			if !slices.Equal(seqs, tc.want) || stream.Cursor() != tc.cursor {
				t.Fatalf("seqs %v, cursor %q", seqs, stream.Cursor())
			}
			if len(f.requests) != 1 || !slices.Equal(f.requests[0].Query["ops"], []string{"update"}) {
				t.Fatal("expected one poll for updates")
			}
		})
	}
}

// dropConnection cuts the connection halfway through a page, as a network cut or a proxy that gives up does. It
// sends the headers first: net/http itself retries a request whose connection closed before any response.
func dropConnection(t *testing.T) reply {
	return func(w http.ResponseWriter, _ *recorded) {
		conn, buf, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		_, _ = buf.WriteString("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{\"data\":[")
		_ = buf.Flush()
		_ = conn.Close()
	}
}

func TestChangesWatchPinsACursorAndResumesAfterADroppedConnection(t *testing.T) {
	f := newFakeServer(t)
	path := "/v2/spaces/spc_1/changes"
	f.queue("GET", path, jsonReply(200, feedJSON("cur_5", false)))
	f.queue("GET", path, dropConnection(t))
	f.queue("GET", path, jsonReply(200, feedJSON("cur_6", false, "6")))
	f.queue("GET", path, apiError(410, "cursor_expired", ""))
	c, sleeps := newTestClient(t, f, WithSpace("spc_1"))
	var seqs []int64
	var last error
	for change, err := range c.Changes.Watch(nil).All(context.Background()) {
		if err != nil {
			last = err
			break
		}
		seqs = append(seqs, change.Seq)
	}
	if len(seqs) != 1 || seqs[0] != 6 {
		t.Fatalf("seqs %v", seqs)
	}
	var apiErr *Error
	if !errors.As(last, &apiErr) || apiErr.Status != 410 {
		t.Fatalf("last %v", last)
	}
	if len(f.requests) != 4 {
		t.Fatalf("%d requests", len(f.requests))
	}
	// The first request pins the cursor without waiting; the one after the dropped connection resumes from it.
	for i, want := range []struct{ cursor, wait string }{{"", ""}, {"cur_5", "30"}, {"cur_5", "30"}, {"cur_6", "30"}} {
		q := f.requests[i].Query
		if q["ops"] != nil || strings.Join(q["cursor"], ",") != want.cursor || strings.Join(q["wait"], ",") != want.wait {
			t.Fatalf("request %d query %v", i, q)
		}
	}
	if len(*sleeps) != 1 || (*sleeps)[0] != 500*time.Millisecond {
		t.Fatalf("sleeps %v", *sleeps)
	}
}

func TestChangesWatchEndsOnAServerErrorMarkedFinal(t *testing.T) {
	f := newFakeServer(t)
	f.queue("GET", "/v2/spaces/spc_1/changes", jsonReply(503, `{"error":{"code":"space_unavailable","status":503,"message":"gone for good","request_id":"req_1","retryable":false}}`))
	c, sleeps := newTestClient(t, f, WithSpace("spc_1"))
	var errs []error
	for _, err := range c.Changes.Watch(&ChangesListParams{Cursor: "cur_1"}).All(context.Background()) {
		errs = append(errs, err)
	}
	var apiErr *Error
	if len(errs) != 1 || !errors.As(errs[0], &apiErr) || apiErr.Code != "space_unavailable" || len(f.requests) != 1 || len(*sleeps) != 0 {
		t.Fatalf("errs %v, %d requests, sleeps %v", errs, len(f.requests), *sleeps)
	}
}
