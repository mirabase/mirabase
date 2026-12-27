package workspace_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/cache"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/ignore"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
	"github.com/mirabase/mirabase/clients/mirabase-cli/test/fakeserver"
)

type rig struct {
	c      *api.Client
	url    string
	branch string
	state  string
	// instance stands for one state directory on one machine.
	instance string
}

func newRig(t *testing.T) *rig {
	t.Helper()
	return newRigWith(t, fakeserver.New(fakeserver.Options{Key: "k"}))
}

func newRigWith(t *testing.T, h http.Handler) *rig {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	c := api.New(srv.URL, "k")
	b, err := c.CreateBranch(context.Background(), "s", api.CreateBranchRequest{Name: "w"}, "")
	if err != nil {
		t.Fatal(err)
	}
	// t.TempDir() is not used: on macOS its path is too long for a unix socket.
	state, err := os.MkdirTemp("/tmp", "mbw")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(state) })
	return &rig{c: c, url: srv.URL, branch: b.ID, state: state, instance: workspace.NewInstance()}
}

func (r *rig) open(t *testing.T) *workspace.Workspace {
	t.Helper()
	m := &workspace.Meta{ID: "id", Instance: r.instance, Dir: "/x", Space: "s", Branch: r.branch, APIURL: r.url, Mode: "mount"}
	w, err := workspace.Open(workspace.Config{API: r.c, Meta: m, StateDir: r.state, LocalIgnored: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := w.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	return w
}

func (r *rig) puts(t *testing.T) int {
	t.Helper()
	resp, err := http.Get(r.url + "/__fake/stats")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var st struct {
		Requests map[string]int `json:"requests"`
	}
	json.NewDecoder(resp.Body).Decode(&st)
	return st.Requests["PUT /v2/spaces/s/files"]
}

func (r *rig) read(t *testing.T, p string) string {
	t.Helper()
	g, err := r.c.GetFile(context.Background(), "s", p, api.GetOptions{Branch: r.branch})
	if err != nil {
		t.Fatal(p, err)
	}
	defer g.Body.Close()
	b, _ := io.ReadAll(g.Body)
	return string(b)
}

func save(t *testing.T, w *workspace.Workspace, p, body string) {
	t.Helper()
	f, err := w.Create(context.Background(), p, 0o644, os.O_CREATE|os.O_WRONLY)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt(context.Background(), []byte(body), 0); err != nil {
		t.Fatal(err)
	}
	if err := f.Flush(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
}

func drain(t *testing.T, w *workspace.Workspace) workspace.DrainResult {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	res := w.Drain(ctx, false)
	if res.Pending != 0 || len(res.Failed) != 0 {
		t.Fatalf("drain: %+v", res)
	}
	return res
}

// An editor saves by writing a temporary file and renaming it over the target; the temporary file must not be uploaded.
func TestAtomicSaveUploadsOnce(t *testing.T) {
	r := newRig(t)
	w := r.open(t)
	defer w.Close()
	save(t, w, "/doc.txt", "v1")
	drain(t, w)
	n := r.puts(t)
	save(t, w, "/.doc.txt.tmp", "v2")
	if err := w.Rename(context.Background(), "/.doc.txt.tmp", "/doc.txt", false); err != nil {
		t.Fatal(err)
	}
	drain(t, w)
	if got := r.puts(t) - n; got != 1 {
		t.Fatalf("one save uploaded %d times", got)
	}
	if got := r.read(t, "/doc.txt"); got != "v2" {
		t.Fatal(got)
	}
	if _, err := r.c.GetFile(context.Background(), "s", "/.doc.txt.tmp", api.GetOptions{Branch: r.branch}); api.StatusOf(err) != 404 {
		t.Fatalf("the temporary file reached the branch: %v", err)
	}
}

// A file created and deleted at once must never reach the server.
func TestCreateThenDeleteNeverUploads(t *testing.T) {
	r := newRig(t)
	w := r.open(t)
	defer w.Close()
	n := r.puts(t)
	save(t, w, "/scratch.txt", "x")
	if err := w.Unlink("/scratch.txt"); err != nil {
		t.Fatal(err)
	}
	drain(t, w)
	if got := r.puts(t) - n; got != 0 {
		t.Fatalf("uploaded %d times", got)
	}
}

// An expired cursor (410) must not stall the workspace: it rereads the whole tree and continues.
func TestExpiredCursorRecovers(t *testing.T) {
	r := newRig(t)
	w := r.open(t)
	save(t, w, "/a.txt", "a")
	drain(t, w)
	w.Close()
	body := strings.NewReader("remote")
	if _, err := r.c.PutFile(context.Background(), "s", r.branch, "/remote.txt", body, 6, api.PutOptions{Idem: "r"}); err != nil {
		t.Fatal(err)
	}
	resp, err := http.Post(r.url+"/__fake/expire", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	w = r.open(t)
	defer w.Close()
	if _, ok := w.Info("/remote.txt"); !ok {
		t.Fatal("the new file was not read after the cursor expired")
	}
	save(t, w, "/b.txt", "b")
	res := drain(t, w)
	if res.FeedError != "" {
		t.Fatalf("the change feed did not recover: %s", res.FeedError)
	}
}

// A rollback writes no per-path events: a mounted workspace relies on the 410 reread and must converge before the next
// open, without waiting for the long poll to wake.
func TestRollbackConvergesBeforeTheNextOpen(t *testing.T) {
	r := newRig(t)
	w := r.open(t)
	defer w.Close()
	ctx := context.Background()
	save(t, w, "/a.txt", "good")
	drain(t, w)
	cp, err := r.c.CreateCheckpoint(ctx, "s", r.branch, "cp", nil, "c")
	if err != nil {
		t.Fatal(err)
	}
	save(t, w, "/extra.txt", "extra")
	drain(t, w)
	if _, err := r.c.Rollback(ctx, "s", r.branch, cp.ID, "r"); err != nil {
		t.Fatal(err)
	}
	w.Revalidate(ctx)
	if _, ok := w.Info("/extra.txt"); ok {
		t.Fatal("a file created after the checkpoint is still visible after the rollback")
	}
	if _, ok := w.Info("/a.txt"); !ok {
		t.Fatal("a file of the checkpoint is missing after the rollback")
	}
	save(t, w, "/b.txt", "b")
	if res := drain(t, w); res.FeedError != "" {
		t.Fatalf("the change feed did not recover: %s", res.FeedError)
	}
}

// While the whole tree is listed, an open and a drain still end when their time is up.
func TestSlowListingHoldsUpNoOpenAndNoDrain(t *testing.T) {
	fake := fakeserver.New(fakeserver.Options{Key: "k"})
	var armed atomic.Bool
	asked, answer := make(chan struct{}, 1), make(chan struct{})
	r := newRigWith(t, http.HandlerFunc(func(rw http.ResponseWriter, q *http.Request) {
		list := strings.HasSuffix(q.URL.Path, "/tree") && q.URL.Query().Has("recursive")
		if armed.Load() && (list || q.Method == http.MethodPut) {
			if list {
				select {
				case asked <- struct{}{}:
				default:
				}
			}
			<-answer
		}
		fake.ServeHTTP(rw, q)
	}))
	w := r.open(t)
	defer w.Close()
	ctx := context.Background()
	armed.Store(true)
	refreshed := make(chan error, 1)
	go func() { refreshed <- w.RefreshTree(ctx) }()
	<-asked
	opened := make(chan struct{})
	go func() {
		defer close(opened)
		short, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
		defer cancel()
		w.Revalidate(short)
	}()
	select {
	case <-opened:
	case <-time.After(10 * time.Second):
		t.Error("the open waited for the listing")
	}
	save(t, w, "/a.txt", "a")
	drained := make(chan workspace.DrainResult, 1)
	go func() {
		short, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
		defer cancel()
		drained <- w.Drain(short, false)
	}()
	select {
	case res := <-drained:
		if !res.TimedOut || res.Pending != 1 {
			t.Errorf("drain: %+v", res)
		}
	case <-time.After(10 * time.Second):
		t.Error("the drain waited for the listing")
	}
	close(answer)
	if err := <-refreshed; err != nil {
		t.Fatal(err)
	}
}

// The server allows 4 concurrent writes per Space and answers 429 to the fifth.
func TestUploadsStayWithinTheSpaceWriteLimit(t *testing.T) {
	fake := fakeserver.New(fakeserver.Options{Key: "k"})
	var active, peak atomic.Int64
	r := newRigWith(t, http.HandlerFunc(func(rw http.ResponseWriter, q *http.Request) {
		if q.Method == http.MethodPut {
			n := active.Add(1)
			defer active.Add(-1)
			for p := peak.Load(); n > p && !peak.CompareAndSwap(p, n); p = peak.Load() {
			}
			time.Sleep(10 * time.Millisecond)
		}
		fake.ServeHTTP(rw, q)
	}))
	w := r.open(t)
	defer w.Close()
	for i := range 20 {
		save(t, w, fmt.Sprintf("/f%d.txt", i), "x")
	}
	drain(t, w)
	if got := peak.Load(); got > 4 {
		t.Fatalf("%d concurrent writes", got)
	}
}

func TestWriteToMemoryIsReadOnly(t *testing.T) {
	r := newRig(t)
	w := r.open(t)
	defer w.Close()
	if _, err := w.Create(context.Background(), workspace.MemoryPath, 0o644, os.O_WRONLY); err == nil {
		t.Fatal("want EROFS")
	}
	if _, err := w.Open(context.Background(), workspace.MemoryPath, os.O_WRONLY); err == nil {
		t.Fatal("want EROFS")
	}
}

// The same directory name on two machines yields the same ID and both sequences start at 1; the idempotency keys must
// not collide.
func TestSamePathOnTwoMachinesDoesNotCollide(t *testing.T) {
	r := newRig(t)
	w := r.open(t)
	save(t, w, "/race.txt", "from-a")
	drain(t, w)
	w.Close()

	state, err := os.MkdirTemp("/tmp", "mbw")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(state)
	b := *r
	b.state, b.instance = state, workspace.NewInstance()
	w = b.open(t)
	defer w.Close()
	save(t, w, "/race.txt", "from-b")
	drain(t, w)
	if got := r.read(t, "/race.txt"); got != "from-b" {
		t.Fatal(got)
	}
}

func TestReadPinsRemoteVersion(t *testing.T) {
	for _, tc := range []struct {
		name       string
		size       int
		cacheFirst bool
	}{
		{"uncached", 3, false},
		{"cached", 3, true},
		{"chunked", workspace.LazyThreshold + 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newRig(t)
			ctx := context.Background()
			put := func(content string) {
				t.Helper()
				if _, err := r.c.PutFile(ctx, "s", r.branch, "/a.txt", strings.NewReader(content), int64(len(content)), api.PutOptions{}); err != nil {
					t.Fatal(err)
				}
			}
			put("abc" + strings.Repeat("x", tc.size-3))
			w := r.open(t)
			defer w.Close()
			open := func() *workspace.File {
				t.Helper()
				f, err := w.Open(ctx, "/a.txt", os.O_RDONLY)
				if err != nil {
					t.Fatal(err)
				}
				return f
			}
			read := func(f *workspace.File, off int64, want string, wantErr error) {
				t.Helper()
				b := make([]byte, 3)
				n, err := f.ReadAt(ctx, b, off)
				if string(b[:n]) != want || !errors.Is(err, wantErr) {
					t.Fatalf("read at %d: got %q, %v; want %q, %v", off, b[:n], err, want, wantErr)
				}
			}
			f := open()
			defer f.Close()
			if tc.cacheFirst {
				read(f, 0, "abc", nil)
			}
			put("defghi")
			if tc.cacheFirst {
				read(f, 0, "abc", nil)
			} else {
				read(f, 0, "", syscall.ESTALE)
			}
			if tc.size > workspace.LazyThreshold {
				read(f, cache.ChunkSize, "", syscall.ESTALE)
			}
			next := open()
			defer next.Close()
			read(next, 0, "def", nil)
			read(next, 3, "ghi", nil)
		})
	}
}

func readAt(t *testing.T, f *workspace.File, off int64, want string, wantErr error) {
	t.Helper()
	b := make([]byte, 3)
	n, err := f.ReadAt(context.Background(), b, off)
	if string(b[:n]) != want || !errors.Is(err, wantErr) {
		t.Fatalf("read at %d: got %q, %v; want %q, %v", off, b[:n], err, want, wantErr)
	}
}

// A server or proxy that ignores If-Range answers a range of the newer version with 206. Its bytes must not be mixed
// into the version the handle reads.
func TestChunkOfOtherVersionIsStale(t *testing.T) {
	fake := fakeserver.New(fakeserver.Options{Key: "k"})
	r := newRigWith(t, http.HandlerFunc(func(rw http.ResponseWriter, q *http.Request) {
		q.Header.Del("If-Range")
		fake.ServeHTTP(rw, q)
	}))
	ctx := context.Background()
	size := workspace.LazyThreshold + 1
	put := func(head, fill string) {
		t.Helper()
		body := head + strings.Repeat(fill, size-len(head))
		if _, err := r.c.PutFile(ctx, "s", r.branch, "/a.txt", strings.NewReader(body), int64(size), api.PutOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	put("abc", "x")
	w := r.open(t)
	defer w.Close()
	f, err := w.Open(ctx, "/a.txt", os.O_RDONLY)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	readAt(t, f, 0, "abc", nil)
	put("def", "y")
	readAt(t, f, cache.ChunkSize, "", syscall.ESTALE)
}

// A read through an old handle must not change what the tree says about the path: neither to a version the handle
// refused nor back to the handle's own version once the tree has moved on.
func TestReadOfOldHandleKeepsNodeMetadata(t *testing.T) {
	type answer struct{ etag, body string }
	var lag atomic.Pointer[answer]
	fake := fakeserver.New(fakeserver.Options{Key: "k"})
	r := newRigWith(t, http.HandlerFunc(func(rw http.ResponseWriter, q *http.Request) {
		// While set, file reads get this answer, as when a read races a write on the server.
		if a := lag.Load(); a != nil && q.Method == http.MethodGet && q.URL.Path == "/v2/spaces/s/files" {
			rw.Header().Set("ETag", a.etag)
			io.WriteString(rw, a.body)
			return
		}
		fake.ServeHTTP(rw, q)
	}))
	ctx := context.Background()
	put := func(content string) {
		t.Helper()
		if _, err := r.c.PutFile(ctx, "s", r.branch, "/a.txt", strings.NewReader(content), int64(len(content)), api.PutOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	info := func(w *workspace.Workspace) workspace.NodeInfo {
		t.Helper()
		n, ok := w.Info("/a.txt")
		if !ok {
			t.Fatal("no /a.txt")
		}
		return n
	}
	open := func(w *workspace.Workspace) *workspace.File {
		t.Helper()
		f, err := w.Open(ctx, "/a.txt", os.O_RDONLY)
		if err != nil {
			t.Fatal(err)
		}
		return f
	}

	t.Run("refused version", func(t *testing.T) {
		defer lag.Store(nil)
		put("abc")
		w := r.open(t)
		defer w.Close()
		f := open(w)
		defer f.Close()
		before := info(w)
		lag.Store(&answer{`"other"`, "defghi"})
		b := make([]byte, 3)
		_, err := f.ReadAt(ctx, b, 0)
		if after := info(w); after != before {
			t.Errorf("a refused version changed the node: %+v, was %+v", after, before)
		}
		if !errors.Is(err, syscall.ESTALE) {
			t.Errorf("read %q, %v; want ESTALE", b, err)
		}
	})

	t.Run("tree moved on", func(t *testing.T) {
		defer lag.Store(nil)
		put("abc")
		w := r.open(t)
		defer w.Close()
		f := open(w)
		defer f.Close()
		old := info(w)
		put("defghi")
		w.Revalidate(ctx)
		now := info(w)
		if now.ETag == old.ETag || now.Size != 6 {
			t.Fatalf("the tree did not see the new version: %+v", now)
		}
		lag.Store(&answer{old.ETag, "abc"})
		readAt(t, f, 0, "abc", nil)
		if after := info(w); after != now {
			t.Fatalf("a read of the old version rolled the node back: %+v, was %+v", after, now)
		}
	})
}

// On a mount, rules in another encoding than UTF-8 do not take the place of the ones that hold.
func TestUnreadableIgnoreRulesKeepTheOldOnes(t *testing.T) {
	r := newRig(t)
	w := r.open(t)
	defer w.Close()
	save(t, w, "/"+ignore.FileName, "日记/\n")
	if !w.Ignored("/日记/a.md", false, true) {
		t.Fatal("the rule does not hold")
	}
	save(t, w, "/"+ignore.FileName, "\xff\xfex\x00")
	if !w.Ignored("/日记/a.md", false, true) {
		t.Fatal("the rule is gone")
	}
	if err := w.LoadIgnore("\xff\xfex\x00"); err == nil {
		t.Fatal("no error")
	}
}

// Many programs save a file by moving a new one over it, or the old one out of the way first. The rules of a mount
// follow the file whichever way it changes.
func TestIgnoreRulesFollowTheFileInAMount(t *testing.T) {
	const rules, private = "/" + ignore.FileName, "/Private/a.md"
	ctx := context.Background()
	r := newRig(t)
	w := r.open(t)
	defer w.Close()
	want := func(what string, out bool) {
		t.Helper()
		if w.Ignored(private, false, true) != out {
			t.Fatalf("%s: left out = %v", what, !out)
		}
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	// redirect saves as a shell does: it empties the file and closes a copy of the handle before the text is written.
	redirect := func(text string) {
		t.Helper()
		f, err := w.Open(ctx, rules, os.O_WRONLY|os.O_TRUNC)
		must(err)
		must(f.Flush())
		if text != "" {
			_, err = f.WriteAt(ctx, []byte(text), 0)
			must(err)
		}
		must(f.Flush())
		must(f.Close())
	}

	save(t, w, "/new", "Private/\n")
	must(w.Rename(ctx, "/new", rules, false))
	want("moved into place", true)
	redirect("\xff\xfex\x00")
	want("redirect of UTF-16", true)
	redirect("other/\n")
	want("redirect of other rules", false)
	save(t, w, "/x.tmp", "Private/\n")
	must(w.Rename(ctx, "/x.tmp", rules, false))
	want("an ignored file moved into place", true)
	must(w.Rename(ctx, rules, rules+"~", false))
	want("moved away", true)
	must(w.Mkdir(rules))
	want("a folder in its place", true)
	must(w.Rmdir(rules))
	save(t, w, rules, "\xff\xfex\x00")
	want("UTF-16 after the old file was moved away", true)
	redirect("Private/\n")
	redirect("")
	want("emptied", false)
	redirect("Private/\n")
	must(w.Unlink(rules))
	want("removed", true)
}

// What the rules leave out stays out when the folder around it gets a name that they do not leave out.
func TestRenamedFolderKeepsWhatIsLeftOut(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	w := r.open(t)
	defer w.Close()
	save(t, w, "/"+ignore.FileName, "work*/\n*.secret\n")
	for from, to := range map[string]string{"/work1": "/project", "/old.tmp": "/new"} {
		for _, d := range []string{"", "/.git", "/sub"} {
			if err := w.Mkdir(from + d); err != nil {
				t.Fatal(err)
			}
		}
		out := []string{"/.git/config", "/.env", "/sub/a.secret"}
		for _, p := range append(out, "/sub/plan.md") {
			save(t, w, from+p, "x")
		}
		if err := w.Rename(ctx, from, to, false); err != nil {
			t.Fatal(err)
		}
		if res := drain(t, w); res.Pending > 0 || len(res.Failed) > 0 {
			t.Fatalf("%+v", res)
		}
		for _, p := range out {
			if _, err := r.c.StatTree(ctx, "s", r.branch, to+p); api.StatusOf(err) != http.StatusNotFound {
				t.Errorf("%s in the Space: %v", to+p, err)
			}
			if got := readMounted(t, w, to+p); got != "x" {
				t.Errorf("%s in the mount: %q", to+p, got)
			}
		}
		if got := r.read(t, to+"/sub/plan.md"); got != "x" {
			t.Errorf("plan.md: %q", got)
		}
	}
}
