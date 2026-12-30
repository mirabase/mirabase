package workspace

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
)

// A branch lists an inherited file without its version metadata. Renaming it on main can leave updated_at
// newer than the content, and editing the bytes in place can leave updated_at unchanged.
func TestRefreshTreeUsesMainFileMTime(t *testing.T) {
	updated := time.Date(2026, 11, 17, 8, 0, 0, 0, time.UTC)
	node := api.TreeNode{Path: "/date.txt", Name: "date.txt", Kind: "file", EntryID: "e", UpdatedAt: updated.Format(time.RFC3339Nano)}
	var main atomic.Pointer[api.TreeNode]
	var heads atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead {
			heads.Add(1)
			n := main.Load()
			w.Header().Set("ETag", n.ETag)
			w.Header().Set("Content-Length", "10")
			if n.ModifiedAt != "" {
				w.Header().Set("Last-Modified", n.ModifiedAt)
			}
			return
		}
		n := node
		if r.URL.Query().Get("branch") == "" {
			n = *main.Load()
		}
		json.NewEncoder(w).Encode(api.TreePage{Data: []api.TreeNode{n}, ChangesCursor: "c"})
	}))
	defer srv.Close()
	w, err := Open(Config{
		API: api.New(srv.URL, "k"), StateDir: t.TempDir(),
		Meta: &Meta{Space: "s", Branch: "b", Mode: "mount"},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()

	first, second, third := updated.Add(-time.Hour), updated.Add(time.Hour+123*time.Nanosecond), updated.Add(2*time.Hour)
	for _, v := range []struct {
		etag, modified string
		feed           bool
		mtime          time.Time
	}{
		{`"v1"`, first.Format(time.RFC3339Nano), false, first},
		{`"v2"`, second.Format(time.RFC3339Nano), false, second},
		// A change event refreshes only the branch path. Stat gets the version's time on HEAD.
		{`"v3"`, third.Format(http.TimeFormat), true, third},
		{`"v4"`, "invalid", true, updated},
		{`"v5"`, "", true, updated},
	} {
		n := node
		size := int64(10)
		n.ETag, n.Size, n.ModifiedAt = v.etag, &size, v.modified
		main.Store(&n)
		if v.feed {
			w.applyEvent(&api.Change{Op: "update", Path: n.Path})
		} else if err := w.RefreshTree(t.Context()); err != nil {
			t.Fatal(err)
		}
		a, err := w.Stat(t.Context(), n.Path)
		if err != nil {
			t.Fatal(err)
		}
		if info, ok := w.Info(n.Path); !ok || info.ETag != v.etag || a.Size != size || !a.MTime.Equal(v.mtime) {
			t.Errorf("got ETag %s, size %d, mtime %v, want %s, %d, %v", info.ETag, a.Size, a.MTime, v.etag, size, v.mtime)
		}
	}
	if got := heads.Load(); got != 3 {
		t.Errorf("got %d HEAD requests, want one for each bare branch path", got)
	}
}

func TestTreeMTimeFallsBackToUpdatedAt(t *testing.T) {
	w := &Workspace{}
	w.root = w.newNode(KindDir, "")
	const updated = "2026-11-17T08:00:00Z"
	for _, tc := range []struct{ kind, modified string }{
		{"file", ""}, {"file", "invalid"}, {"dir", "2026-11-16T08:00:00Z"}, {"symlink", "2026-11-16T08:00:00Z"},
	} {
		n := w.upsertLocked(&api.TreeNode{Path: "/x", Kind: tc.kind, ModifiedAt: tc.modified, UpdatedAt: updated})
		if got := n.MTime.Format(time.RFC3339Nano); got != updated {
			t.Errorf("%s with modified_at %q: mtime %s, want %s", tc.kind, tc.modified, got, updated)
		}
	}
}

func TestLateHeadKeepsNewerFileMetadata(t *testing.T) {
	for _, dirty := range []bool{false, true} {
		w := &Workspace{}
		w.root = w.newNode(KindDir, "")
		n := w.upsertLocked(&api.TreeNode{Kind: "file", Path: "/x"})
		newer := time.Date(2026, 11, 17, 8, 0, 0, 0, time.UTC)
		srv := httptest.NewServer(http.HandlerFunc(func(out http.ResponseWriter, r *http.Request) {
			// A local write or a complete listing finishes while HEAD is in flight.
			w.mu.Lock()
			n.dirty, n.metaStale = dirty, dirty
			n.MTime, n.Size = newer, 42
			w.mu.Unlock()
			out.Header().Set("Content-Length", "10")
			out.Header().Set("Last-Modified", newer.Add(-time.Hour).Format(http.TimeFormat))
		}))
		w.api = api.New(srv.URL, "k")
		a, err := w.Stat(t.Context(), "/x")
		srv.Close()
		if err != nil || !a.MTime.Equal(newer) || a.Size != 42 {
			t.Errorf("dirty=%t: late HEAD replaced newer metadata: %+v, %v", dirty, a, err)
		}
	}
}

func TestLateHeadRejectsReplacedFile(t *testing.T) {
	w := &Workspace{}
	w.root = w.newNode(KindDir, "")
	n := w.upsertLocked(&api.TreeNode{Kind: "file", Path: "/x"})
	srv := httptest.NewServer(http.HandlerFunc(func(out http.ResponseWriter, r *http.Request) {
		w.mu.Lock()
		w.removeLocked(n)
		w.upsertLocked(&api.TreeNode{Kind: "file", Path: "/x"})
		w.mu.Unlock()
		out.Header().Set("Content-Length", "10")
	}))
	defer srv.Close()
	w.api = api.New(srv.URL, "k")
	if _, err := w.Stat(t.Context(), "/x"); err != syscall.ENOENT {
		t.Errorf("stat of a replaced file: got %v, want ENOENT", err)
	}
}
