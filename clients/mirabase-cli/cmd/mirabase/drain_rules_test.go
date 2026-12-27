package main

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/syncer"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
)

func writesFail(t *testing.T, on bool) {
	t.Helper()
	n := "0"
	if on {
		n = "-1"
	}
	resp, err := http.Post(os.Getenv("MIRABASE_API_URL")+"/__fake/fault", "application/json", bytes.NewReader([]byte(
		`{"status":503,"code":"unavailable","match":"PUT /v2/spaces|POST /v2/spaces/s/files/batch|POST /v2/spaces/s/tree","count":`+n+`}`)))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
}

func inSpace(t *testing.T, c *api.Client, branch, p string) bool {
	t.Helper()
	g, err := c.GetFile(context.Background(), "s", p, api.GetOptions{Branch: branch})
	if api.StatusOf(err) == 404 {
		return false
	}
	if err != nil {
		t.Fatal(err)
	}
	g.Body.Close()
	return true
}

func putInSpace(t *testing.T, c *api.Client, branch, p, body string) {
	t.Helper()
	if _, err := c.PutFile(context.Background(), "s", branch, p, strings.NewReader(body), int64(len(body)), api.PutOptions{}); err != nil {
		t.Fatal(err)
	}
}

// queueWrites leaves the writes of dir waiting, as a sync that ended while the server was away.
func queueWrites(t *testing.T, dir string) string {
	t.Helper()
	c, err := api.FromEnv()
	if err != nil {
		t.Fatal(err)
	}
	m, sd, err := openState(context.Background(), wsOpts{dir: dir, space: "s", mode: "sync", client: c})
	if err != nil {
		t.Fatal(err)
	}
	w, err := workspace.Open(workspace.Config{API: c, Meta: m, StateDir: sd, RevalidateTTL: time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	s := syncer.New(w, dir, sd)
	writesFail(t, true)
	if err := w.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := s.Cycle(context.Background()); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	n := w.PendingCount()
	w.Close()
	writesFail(t, false)
	if n == 0 {
		t.Fatal("nothing waits")
	}
	return m.Branch
}

func drainRun(t *testing.T, args ...string) (int, string) {
	t.Helper()
	var code int
	out := stdout(t, func() {
		var err error
		if code, err = cmdDrain(context.Background(), args); err != nil {
			t.Fatal(err)
		}
	})
	return code, out
}

func TestDrainAloneGoesByTheSpacesRules(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	put(t, filepath.Join(dir, ".mirabaseignore"), "x/\n")
	syncOnce(t, dir)
	os.Mkdir(filepath.Join(dir, "Journal"), 0o755)
	os.Mkdir(filepath.Join(dir, "Saved"), 0o755)
	put(t, filepath.Join(dir, "Journal", "j.md"), "x")
	put(t, filepath.Join(dir, "Saved", "s.md"), "x")
	put(t, filepath.Join(dir, "ok.md"), "x")
	b := queueWrites(t, dir)
	putInSpace(t, c, b, "/.mirabaseignore", "x/\nSaved/\nJournal/\n")
	code, out := drainRun(t, dir)
	if inSpace(t, c, b, "/Journal/j.md") || inSpace(t, c, b, "/Saved/s.md") {
		t.Error("a file that a new rule leaves out was uploaded")
	}
	if !inSpace(t, c, b, "/ok.md") || code == 1 {
		t.Errorf("exit %d, %s", code, out)
	}
}

// drain alone looks at the directory before it sends: a write goes only when the file is still where it was.
func TestDrainAloneLooksAtTheFolder(t *testing.T) {
	for name, c := range map[string]struct {
		change func(t *testing.T, dir string)
		sent   []string
		code   int
	}{
		"renamed": {func(t *testing.T, dir string) {
			if err := os.Rename(filepath.Join(dir, "drafts"), filepath.Join(dir, "final")); err != nil {
				t.Fatal(err)
			}
		}, []string{"/final/d.md"}, 0},
		"renamed to what a rule leaves out": {func(t *testing.T, dir string) {
			if err := os.Rename(filepath.Join(dir, "drafts"), filepath.Join(dir, "x")); err != nil {
				t.Fatal(err)
			}
		}, nil, 0},
		"a link to the folder": {func(t *testing.T, dir string) {
			if err := os.Rename(filepath.Join(dir, "drafts"), filepath.Join(dir, "x")); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink("x", filepath.Join(dir, "drafts")); err != nil {
				t.Fatal(err)
			}
		}, nil, -1},
		"a link to the file": {func(t *testing.T, dir string) {
			os.Mkdir(filepath.Join(dir, "x"), 0o755)
			if err := os.Rename(filepath.Join(dir, "drafts", "d.md"), filepath.Join(dir, "x", "d.md")); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink("../x/d.md", filepath.Join(dir, "drafts", "d.md")); err != nil {
				t.Fatal(err)
			}
		}, nil, -1},
	} {
		t.Run(name, func(t *testing.T) {
			space := fakeSpace(t)
			shortState(t)
			dir := t.TempDir()
			put(t, filepath.Join(dir, ".mirabaseignore"), "x/\n")
			syncOnce(t, dir)
			os.Mkdir(filepath.Join(dir, "drafts"), 0o755)
			put(t, filepath.Join(dir, "drafts", "d.md"), "text")
			b := queueWrites(t, dir)
			c.change(t, dir)
			code, out := drainRun(t, dir)
			if c.code >= 0 && code != c.code {
				t.Errorf("exit %d, want %d: %s", code, c.code, out)
			}
			for _, p := range []string{"/drafts/d.md", "/final/d.md", "/x/d.md"} {
				if got, want := inSpace(t, space, b, p), slices.Contains(c.sent, p); got != want {
					t.Errorf("%s in the Space: %v, want %v", p, got, want)
				}
			}
		})
	}
}

// Without readable rules drain sends nothing, says how to put that right, and keeps the writes.
func TestDrainAloneWithoutReadableRules(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	dir := filepath.Join(t.TempDir(), "my notes")
	os.Mkdir(dir, 0o755)
	rules := filepath.Join(dir, ".mirabaseignore")
	put(t, rules, "x/\n")
	syncOnce(t, dir)
	put(t, filepath.Join(dir, "a.md"), "text")
	b := queueWrites(t, dir)
	put(t, filepath.Join(filepath.Dir(dir), "shared"), "x/\ny/\n")
	os.Remove(rules)
	if err := os.Symlink("../shared", rules); err != nil {
		t.Fatal(err)
	}
	code, out := 0, ""
	said := printed(t, &os.Stderr, func() { code, out = drainRun(t, dir) })
	if code != 1 || inSpace(t, c, b, "/a.md") {
		t.Fatalf("exit %d, sent %v: %s", code, inSpace(t, c, b, "/a.md"), out)
	}
	_, command, ok := strings.Cut(out+said, "in its place: ")
	if !ok {
		t.Fatalf("no command in %q", out+said)
	}
	command, _, _ = strings.Cut(command, "\n")
	if msg, err := exec.Command("sh", "-c", command).CombinedOutput(); err != nil {
		t.Fatalf("%s: %v %s", command, err, msg)
	}
	if fi, err := os.Lstat(rules); err != nil || !fi.Mode().IsRegular() {
		t.Fatalf("%v %v", fi, err)
	}
	if code, out := drainRun(t, dir); code != 0 || !inSpace(t, c, b, "/a.md") {
		t.Errorf("afterwards: exit %d %s", code, out)
	}
}

func TestDrainWithoutTheFolder(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	base := t.TempDir()
	dir := filepath.Join(base, "old")
	os.Mkdir(dir, 0o755)
	put(t, filepath.Join(dir, "a.md"), "a")
	syncOnce(t, dir)
	os.Rename(dir, dir+"2")
	if code, out := drainRun(t); code != 0 {
		t.Errorf("empty queue: exit %d %s", code, out)
	}
	os.Rename(dir+"2", dir)
	put(t, filepath.Join(dir, "b.md"), "b")
	b := queueWrites(t, dir)
	os.Rename(dir, dir+"2")
	for range 2 {
		if code, _ := drainRun(t); code != 1 {
			t.Errorf("exit %d with waiting writes", code)
		}
	}
	if inSpace(t, c, b, "/b.md") {
		t.Error("sent from a folder that is gone")
	}
	drainRun(t, "--ack")
	if code, _ := drainRun(t); code != 0 {
		t.Errorf("after ack: exit %d", code)
	}
	os.Rename(dir+"2", dir)
	if code, out := syncOnce(t, dir); code != 0 || !inSpace(t, c, b, "/b.md") {
		t.Errorf("back again: exit %d %s", code, out)
	}
}

// What the installer does: each import goes to a new branch and is merged.
func TestEditedRulesReachEachNewBranch(t *testing.T) {
	for name, next := range map[string]string{"add": "Journal/\nDrafts/\n", "remove": "# nothing\n", "replace": "Diary/\n", "comment": "Journal/\n# seen\n", "same": "Journal/\n"} {
		t.Run(name, func(t *testing.T) {
			c := fakeSpace(t)
			shortState(t)
			dir := t.TempDir()
			run := func(b string) (int, string) {
				br, err := c.CreateBranch(context.Background(), "s", api.CreateBranchRequest{Name: b}, b)
				if err != nil {
					t.Fatal(err)
				}
				b = br.ID
				code, out := syncOnce(t, dir, "--branch", b)
				if code == 0 || code == 3 {
					if _, err := c.Merge(context.Background(), "s", b, api.MergeRequest{Message: "m"}, "m"+b); err != nil {
						t.Fatal(err)
					}
				}
				return code, out
			}
			put(t, filepath.Join(dir, ".mirabaseignore"), "Journal/\n")
			for _, b := range []string{"b1", "b2"} {
				if code, out := run(b); code != 0 {
					t.Fatalf("%s: exit %d %s", b, code, out)
				}
			}
			put(t, filepath.Join(dir, ".mirabaseignore"), next)
			for _, b := range []string{"b3", "b4"} {
				if code, out := run(b); code != 0 {
					t.Errorf("%s: exit %d %s", b, code, out)
				}
			}
			if got, _ := os.ReadFile(filepath.Join(dir, ".mirabaseignore")); string(got) != next {
				t.Errorf("here %q", got)
			}
			g, err := c.GetFile(context.Background(), "s", "/.mirabaseignore", api.GetOptions{})
			if err != nil {
				t.Fatal(err)
			}
			var buf bytes.Buffer
			buf.ReadFrom(g.Body)
			if buf.String() != next {
				t.Errorf("space %q", buf.String())
			}
			// The main line gets a stricter file, and an unedited one here takes it without a copy.
			putInSpace(t, c, "", "/.mirabaseignore", next+"More/\n")
			if code, out := run("b5"); code != 0 {
				t.Errorf("stricter: exit %d %s", code, out)
			}
			putInSpace(t, c, "", "/.mirabaseignore", "zzz/\n")
			if code, _ := run("b6"); code != 1 {
				t.Errorf("weaker: exit %d", code)
			}
		})
	}
}

func TestMountWaitsForTheWritesOfSync(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	put(t, filepath.Join(dir, "a.md"), "a")
	queueWrites(t, dir)
	if _, _, err := openState(context.Background(), wsOpts{dir: dir, space: "s", mode: "mount", client: c}); err == nil || !strings.Contains(err.Error(), "run drain first") {
		t.Errorf("%v", err)
	}
	if code, out := drainRun(t, dir); code != 0 {
		t.Errorf("%d %s", code, out)
	}
	if _, _, err := openState(context.Background(), wsOpts{dir: dir, space: "s", mode: "mount", client: c}); err != nil {
		t.Error(err)
	}
}

// through puts f in front of the fake server. f answers a request itself when it returns true.
func through(t *testing.T, f func(w http.ResponseWriter, r *http.Request) bool) {
	t.Helper()
	to, err := url.Parse(os.Getenv("MIRABASE_API_URL"))
	if err != nil {
		t.Fatal(err)
	}
	p := httputil.NewSingleHostReverseProxy(to)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !f(w, r) {
			p.ServeHTTP(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	t.Setenv("MIRABASE_API_URL", srv.URL)
}

// A run that could not look at the rules again after they changed is not a run that uploaded everything.
func TestRunThatCannotReadTheRulesAgain(t *testing.T) {
	fakeSpace(t)
	shortState(t)
	var armed, changed atomic.Bool
	through(t, func(w http.ResponseWriter, r *http.Request) bool {
		if !armed.Load() || r.URL.Query().Get("path") != "/.mirabaseignore" {
			return false
		}
		if r.Method == http.MethodPut {
			changed.Store(true)
		} else if changed.Load() {
			w.WriteHeader(http.StatusForbidden)
			return true
		}
		return false
	})
	dir := t.TempDir()
	put(t, filepath.Join(dir, ".mirabaseignore"), "Private/\n")
	os.Mkdir(filepath.Join(dir, "Private"), 0o755)
	put(t, filepath.Join(dir, "Private", "p.md"), "x")
	syncOnce(t, dir)
	armed.Store(true)
	put(t, filepath.Join(dir, ".mirabaseignore"), "x/\n")
	if code, out := syncOnce(t, dir); code != exitFailed || strings.Contains(out, "everything uploaded") {
		t.Errorf("exit %d: %s", code, out)
	}
	armed.Store(false)
	if code, out := syncOnce(t, dir); code != exitOK {
		t.Errorf("afterwards: exit %d: %s", code, out)
	}
}

// A first sync that ends before it has a branch leaves nothing that a drain could turn against the next one.
func TestDrainAfterAFirstSyncWithoutABranch(t *testing.T) {
	fakeSpace(t)
	shortState(t)
	var fail atomic.Bool
	through(t, func(w http.ResponseWriter, r *http.Request) bool {
		if fail.Load() && r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/branches") {
			w.WriteHeader(http.StatusServiceUnavailable)
			return true
		}
		return false
	})
	dir := t.TempDir()
	put(t, filepath.Join(dir, "a.md"), "x")
	fail.Store(true)
	if _, err := cmdSync(context.Background(), []string{dir, "--space", "s", "--once"}); err == nil {
		t.Fatal("no error")
	}
	fail.Store(false)
	drainRun(t, dir)
	for range 2 {
		if code, out := syncOnce(t, dir); code != exitOK {
			t.Errorf("exit %d: %s", code, out)
		}
	}
}
