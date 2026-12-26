package syncer_test

import (
	"net/http"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/test/fakeserver"
)

// A file of the branch that is unchanged since main is compared by the ETag that main lists: no run downloads it to
// find that out. A read that the server puts off is sent again.
func TestLaterRunsDownloadNothingAgain(t *testing.T) {
	fake := fakeserver.New(fakeserver.Options{Key: "k", MinimalMain: true})
	var busy, reads atomic.Int32
	r := newRigOn(t, http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		p := req.URL.Query().Get("path")
		note := req.Method == "GET" && strings.HasSuffix(req.URL.Path, "/files") && !strings.HasPrefix(p, "/.mirabase/")
		if note {
			reads.Add(1)
		}
		if note && busy.Add(-1) >= 0 {
			w.Header().Set("Retry-After", "1")
			w.WriteHeader(http.StatusTooManyRequests)
			w.Write([]byte(`{"error":{"code":"rate_limited","message":"too many requests"}}`))
			return
		}
		fake.ServeHTTP(w, req)
	}))
	main := *r
	main.branch = ""
	for _, p := range []string{"/a.md", "/b.md", "/c.md"} {
		main.putRemote(t, p, p)
	}
	busy.Store(2)
	r.held(t, "")
	reads.Store(0)
	main.putRemote(t, "/b.md", "newer")
	r.held(t, "")
	if got := reads.Load(); got != 1 {
		t.Fatalf("%d downloads for one changed file", got)
	}
	if got := read(t, filepath.Join(r.dir, "b.md")); got != "newer" {
		t.Fatalf("b.md = %q", got)
	}
}
