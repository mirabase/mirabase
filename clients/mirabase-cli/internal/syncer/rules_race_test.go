package syncer_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
	"github.com/mirabase/mirabase/clients/mirabase-cli/test/fakeserver"
)

// between stands in front of the fake server. f answers a request itself when it returns true.
type between struct {
	h http.Handler
	f atomic.Pointer[func(w http.ResponseWriter, r *http.Request) bool]
}

func (b *between) run(f func(w http.ResponseWriter, r *http.Request) bool) { b.f.Store(&f) }

func (b *between) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if f := b.f.Load(); f != nil && (*f)(w, r) {
		return
	}
	b.h.ServeHTTP(w, r)
}

func newBetween(t *testing.T) (*rig, *between) {
	b := &between{h: fakeserver.New(fakeserver.Options{Key: "k"})}
	return newRigOn(t, b), b
}

func isFile(r *http.Request, method, p string) bool {
	return r.Method == method && strings.HasSuffix(r.URL.Path, "/files") && r.URL.Query().Get("path") == p
}

func refused(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	w.Write([]byte(`{"error":{"code":"` + code + `","message":"injected"}}`))
}

// The Space's text can be the one this file had a moment ago. An edit made since then is not a second opinion.
func TestRulesSavedTwice(t *testing.T) {
	const first, second = "x/\nPriv\n", "x/\nPrivate/\n"
	check := func(t *testing.T, r *rig, res workspace.DrainResult) {
		t.Helper()
		if notSynced(res) != "" {
			t.Errorf("%+v", res)
		}
		if got, _ := r.remote(t, rulesFile); got != second {
			t.Errorf("space %q", got)
		}
	}
	t.Run("after the first one arrived", func(t *testing.T) {
		r := newRig(t)
		r.rules(t, "x/\n")
		w, s := r.start(t)
		defer w.Close()
		r.drain(t, w)
		r.rules(t, first)
		if err := s.Cycle(context.Background()); err != nil {
			t.Fatal(err)
		}
		eventually(t, "the first save arrives", func() bool { return w.PendingCount() == 0 })
		r.rules(t, second)
		check(t, r, r.drain(t, w))
	})
	t.Run("while the first one is sent", func(t *testing.T) {
		r, b := newBetween(t)
		r.rules(t, "x/\n")
		w, s := r.start(t)
		defer w.Close()
		r.drain(t, w)
		arrived, release := make(chan struct{}), make(chan struct{})
		var once atomic.Bool
		b.run(func(w http.ResponseWriter, q *http.Request) bool {
			if isFile(q, "PUT", rulesFile) && once.CompareAndSwap(false, true) {
				close(arrived)
				<-release
			}
			return false
		})
		r.rules(t, first)
		if err := s.Cycle(context.Background()); err != nil {
			t.Fatal(err)
		}
		<-arrived
		r.rules(t, second)
		if err := s.Cycle(context.Background()); err != nil {
			t.Fatal(err)
		}
		close(release)
		check(t, r, r.drain(t, w))
	})
	t.Run("without an answer to the first one", func(t *testing.T) {
		r, b := newBetween(t)
		r.rules(t, "x/\n")
		r.once(t)
		b.run(func(w http.ResponseWriter, q *http.Request) bool {
			if q.Method != "PUT" {
				return false
			}
			b.h.ServeHTTP(httptest.NewRecorder(), q)
			refused(w, 503, "unavailable")
			return true
		})
		r.rules(t, first)
		w, _ := r.start(t)
		eventually(t, "the first save arrives", func() bool { got, _ := r.remote(t, rulesFile); return got == first })
		w.Close()
		b.run(func(http.ResponseWriter, *http.Request) bool { return false })
		r.rules(t, second)
		res, _ := r.once(t)
		check(t, r, res)
	})
	t.Run("the Space goes back to an old text of this folder", func(t *testing.T) {
		r := newRig(t)
		r.rules(t, "x/\n")
		r.held(t, "")
		r.putRemote(t, rulesFile, second)
		r.held(t, "")
		r.putRemote(t, rulesFile, "x/\n")
		r.held(t, rulesFile)
		if got := read(t, filepath.Join(r.dir, rulesFile)); got != second {
			t.Errorf("here %q", got)
		}
	})
}

// Rules saved elsewhere hold for what waits here, also when a save of the rules made here waits.
func TestRulesSavedElsewhereWhileASaveWaits(t *testing.T) {
	r, b := newBetween(t)
	r.rules(t, "x/\n")
	w, s := r.start(t)
	defer w.Close()
	r.drain(t, w)
	arrived, release := make(chan struct{}), make(chan struct{})
	var once atomic.Bool
	b.run(func(w http.ResponseWriter, q *http.Request) bool {
		if isFile(q, "PUT", "/0slow.md") && once.CompareAndSwap(false, true) {
			close(arrived)
			<-release
		}
		return false
	})
	write(t, filepath.Join(r.dir, "0slow.md"), "x")
	if err := s.Cycle(context.Background()); err != nil {
		t.Fatal(err)
	}
	<-arrived
	write(t, filepath.Join(r.dir, "Private", "q.md"), "x")
	r.rules(t, "x/\n# mine\n")
	if err := s.Cycle(context.Background()); err != nil {
		t.Fatal(err)
	}
	r.putRemote(t, rulesFile, "x/\nPrivate/\n")
	time.Sleep(time.Second) // The change feed names it.
	close(release)
	res := r.drain(t, w)
	r.gone(t, "/Private/q.md")
	if got, _ := r.remote(t, rulesFile); got != "x/\nPrivate/\n" || len(res.Conflicts) != 1 {
		t.Errorf("space %q, %+v", got, res)
	}
}

// The branch can go between an event of the change feed and the look at its path. That deletes nothing here.
func TestBranchGoesWhileAPathIsLookedUp(t *testing.T) {
	r, b := newBetween(t)
	write(t, filepath.Join(r.dir, "f.md"), "x")
	r.once(t)
	w, s := r.start(t)
	defer w.Close()
	var lost atomic.Bool
	b.run(func(w http.ResponseWriter, q *http.Request) bool {
		if strings.HasSuffix(q.URL.Path, "/tree") && q.URL.Query().Get("path") == "/f.md" {
			lost.Store(true)
		}
		if lost.Load() && strings.HasPrefix(q.URL.Path, "/v2/") {
			refused(w, 404, "branch_not_found")
			return true
		}
		return false
	})
	r.putRemote(t, "/f.md", "y")
	eventually(t, "the path is looked up", lost.Load)
	time.Sleep(300 * time.Millisecond)
	s.Cycle(context.Background())
	if got := read(t, filepath.Join(r.dir, "f.md")); got != "x" {
		t.Errorf("here %q", got)
	}
}

func timedDrain(t *testing.T, w *workspace.Workspace) (workspace.DrainResult, time.Duration) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	at := time.Now()
	return w.Drain(ctx, false), time.Since(at)
}

// The server can refuse to read a file whose content another file has as well. Its hash says which text it is.
func TestRulesWhoseContentCannotBeRead(t *testing.T) {
	for _, text := range []string{"", "x/\n# mine\n"} {
		r, b := newBetween(t)
		r.rules(t, "x/\n")
		r.held(t, "")
		b.run(func(w http.ResponseWriter, q *http.Request) bool {
			if isFile(q, "GET", rulesFile) {
				refused(w, 503, "original_unavailable")
				return true
			}
			return false
		})
		at := time.Now().Add(-5 * time.Second)
		r.rules(t, text)
		os.Chtimes(filepath.Join(r.dir, rulesFile), at, at)
		for _, name := range []string{"a.md", "b.md"} {
			write(t, filepath.Join(r.dir, name), "x")
			w, s := r.open(t)
			if err := w.Start(context.Background()); err != nil {
				t.Fatal(err)
			}
			if err := s.Cycle(context.Background()); err != nil {
				t.Errorf("%q: %v", text, err)
			}
			if res, _ := timedDrain(t, w); res.Blocked != "" || res.Pending > 0 || notSynced(res) != "" {
				t.Errorf("%q: %+v", text, res)
			}
			w.Close()
			r.there(t, "/"+name)
		}
	}
}

// A folder that waits to be created and gives way to a link or a file is not created.
func TestWaitingFolderGivesWay(t *testing.T) {
	for _, c := range [][2]string{{"link", "in.md"}, {"file", "in.md"}, {"link", ""}, {"file", ""}} {
		kind := c[0]
		t.Run(kind+" for a folder with "+c[1], func(t *testing.T) {
			r := newRig(t)
			write(t, filepath.Join(r.dir, "a.md"), "x")
			r.once(t)
			p := filepath.Join(r.dir, "lk")
			if err := os.Mkdir(p, 0o755); err != nil {
				t.Fatal(err)
			}
			if c[1] != "" {
				write(t, filepath.Join(p, c[1]), "x")
			}
			r.queued(t)
			if err := os.RemoveAll(p); err != nil {
				t.Fatal(err)
			}
			shown := "lk -> a.md"
			if kind == "link" {
				link(t, "a.md", p)
			} else {
				write(t, p, "now a file")
				shown = "lk: now a file"
			}
			for range 2 {
				r.held(t, "")
				want(t, "branch", r.branchListing(t), "a.md: x", shown)
				want(t, "local", listing(t, r.dir), "a.md: x", shown)
			}
		})
	}
}

// Deletions that wait are for files that were gone. With the files back they are not sent.
func TestWaitingDeletionOfAFileThatIsBack(t *testing.T) {
	r := newRig(t)
	notes := filepath.Join(r.dir, "notes")
	for _, n := range []string{"a.md", "b.md"} {
		write(t, filepath.Join(notes, n), n)
	}
	r.once(t)
	// A run that is killed has the deletions in its journal and not yet in the manifest.
	manifest := filepath.Join(r.state, "sync-manifest.json")
	before := read(t, manifest)
	away := filepath.Join(t.TempDir(), "notes")
	if err := os.Rename(notes, away); err != nil {
		t.Fatal(err)
	}
	r.queued(t)
	if err := os.WriteFile(manifest, []byte(before), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(away, notes); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		r.held(t, "")
		r.there(t, "/notes/a.md", "/notes/b.md")
		want(t, "local", listing(t, r.dir), "notes/", "notes/a.md: a.md", "notes/b.md: b.md")
	}
}

// Rules that turn unusable while writes wait end a drain at once: the server has nothing to add.
func TestDrainEndsWhenTheRulesCannotBeUsed(t *testing.T) {
	for name, spoil := range map[string]func(t *testing.T, r *rig){
		"not text here": func(t *testing.T, r *rig) { r.rules(t, "\xff\xfex\x00") },
		"a link here": func(t *testing.T, r *rig) {
			p := filepath.Join(r.dir, rulesFile)
			if err := os.Rename(p, filepath.Join(r.dir, "real")); err != nil {
				t.Fatal(err)
			}
			link(t, "real", p)
		},
		"not text in the Space": func(t *testing.T, r *rig) { r.putRemote(t, rulesFile, "\xff\xfex\x00") },
	} {
		t.Run(name, func(t *testing.T) {
			r, b := newBetween(t)
			r.rules(t, "x/\n")
			r.once(t)
			arrived, release := make(chan struct{}), make(chan struct{})
			var once atomic.Bool
			b.run(func(w http.ResponseWriter, q *http.Request) bool {
				if isFile(q, "PUT", "/0slow.md") && once.CompareAndSwap(false, true) {
					close(arrived)
					<-release
				}
				return false
			})
			write(t, filepath.Join(r.dir, "0slow.md"), "x")
			w, s := r.start(t)
			defer w.Close()
			<-arrived
			write(t, filepath.Join(r.dir, "a.md"), "x")
			if err := s.Cycle(context.Background()); err != nil {
				t.Fatal(err)
			}
			time.AfterFunc(time.Second, func() { spoil(t, r); time.Sleep(500 * time.Millisecond); close(release) })
			res, took := timedDrain(t, w)
			if res.Blocked == "" || res.TimedOut || took > 10*time.Second {
				t.Errorf("after %v: %+v", took, res)
			}
			r.gone(t, "/a.md")
			os.Remove(filepath.Join(r.dir, rulesFile))
			r.rules(t, "x/\n# fixed\n")
			if res := r.drain(t, w); res.Blocked != "" || notSynced(res) != "" {
				t.Errorf("after the correction: %+v", res)
			}
			r.there(t, "/a.md")
		})
	}
}

// The correction is visible on the server before its change event reaches the syncer.
func TestDrainRetriesUnreadableSpaceRulesBeforeTheFeedCatchesUp(t *testing.T) {
	r, b := newBetween(t)
	write(t, filepath.Join(r.dir, "Journal", "j.md"), "private")
	write(t, filepath.Join(r.dir, "ok.md"), "public")
	r.queued(t)
	r.putRemote(t, rulesFile, "\xff\xfeJ\x00")
	b.run(func(_ http.ResponseWriter, q *http.Request) bool {
		if strings.HasSuffix(q.URL.Path, "/changes") && q.URL.Query().Get("wait") != "" {
			<-q.Context().Done()
			return true
		}
		return false
	})
	w, _ := r.open(t)
	defer w.Close()
	if err := w.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	if res, _ := timedDrain(t, w); res.Pending == 0 || !strings.Contains(res.Blocked, "in the Space") {
		t.Fatalf("before correction: %+v", res)
	}
	r.gone(t, "/Journal/j.md", "/ok.md")
	r.putRemote(t, rulesFile, "Journal/\n")
	if res := r.drain(t, w); res.Blocked != "" || notSynced(res) != "" {
		t.Errorf("after correction: %+v", res)
	}
	r.gone(t, "/Journal/j.md")
	r.there(t, "/ok.md")
}

// What a run says of the rules goes when they can be read again.
func TestOldNoticeGoesWhenTheRulesCanBeRead(t *testing.T) {
	r, b := newBetween(t)
	r.rules(t, "x/\n")
	r.once(t)
	w, s := r.start(t)
	defer w.Close()
	r.drain(t, w)
	b.run(func(w http.ResponseWriter, q *http.Request) bool {
		if q.Method == "GET" && strings.HasSuffix(q.URL.Path, "/tree") && q.URL.Query().Get("path") == rulesFile {
			refused(w, 503, "unavailable")
			return true
		}
		return false
	})
	w.RulesUnread()
	eventually(t, "a run that cannot read them", func() bool { return s.Cycle(context.Background()) != nil })
	b.run(func(http.ResponseWriter, *http.Request) bool { return false })
	if err := s.Rescan(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	left, err := workspace.ReadNotSynced(r.state)
	if err != nil || len(left) > 0 {
		t.Errorf("%v %v", left, err)
	}
}

// Whoever joins a Space whose rules bring something back gets a command that puts these rules here.
func TestCommandForRulesThatBringSomethingBack(t *testing.T) {
	const text = "*.log\n!keep.log\nit's/\n"
	r := newRig(t)
	r.putRemote(t, rulesFile, text)
	res, _ := r.once(t)
	if len(res.NotSynced) != 1 {
		t.Fatalf("%+v", res)
	}
	_, cmd, ok := strings.Cut(res.NotSynced[0].Reason, "takes them over: ")
	if !ok {
		t.Fatal(res.NotSynced[0].Reason)
	}
	if msg, err := exec.Command("sh", "-c", cmd).CombinedOutput(); err != nil {
		t.Fatalf("%s: %v %s", cmd, err, msg)
	}
	if got := read(t, filepath.Join(r.dir, rulesFile)); got != text {
		t.Errorf("%q", got)
	}
	r.held(t, "")
}

// The tree of a branch has no hash for a file of main. The server still says that it is empty.
func TestEmptyRulesOfMainThatCannotBeRead(t *testing.T) {
	b := &between{h: fakeserver.New(fakeserver.Options{Key: "k", MinimalMain: true})}
	r := newRigOn(t, b)
	if _, err := r.c.PutFile(context.Background(), "s", "", rulesFile, strings.NewReader(""), 0, api.PutOptions{}); err != nil {
		t.Fatal(err)
	}
	b.run(func(w http.ResponseWriter, q *http.Request) bool {
		if isFile(q, "GET", rulesFile) {
			refused(w, 503, "original_unavailable")
			return true
		}
		return false
	})
	write(t, filepath.Join(r.dir, "a.md"), "x")
	w, _ := r.start(t)
	defer w.Close()
	if res, _ := timedDrain(t, w); res.Blocked != "" || res.Pending > 0 || notSynced(res) != "" {
		t.Errorf("%+v", res)
	}
	r.there(t, "/a.md")
}

// A write that waits is sent when iCloud Drive has moved the file off the disk since, and not when it cannot be read.
func TestWaitingWriteOfAFileThatIsNotReadable(t *testing.T) {
	for _, where := range []string{"iCloud", "unreadable"} {
		r := newRig(t)
		r.once(t)
		p := filepath.Join(r.dir, "f.md")
		write(t, p, "text")
		r.queued(t)
		if err := os.Remove(p); err != nil {
			t.Fatal(err)
		}
		if where == "iCloud" {
			write(t, filepath.Join(r.dir, ".f.md.icloud"), "bplist")
		} else {
			write(t, p, "other")
			if err := os.Chmod(p, 0); err != nil {
				t.Fatal(err)
			}
			if _, err := os.ReadFile(p); err == nil {
				t.Skip("root reads everything")
			}
		}
		res, _ := r.once(t)
		if _, ok := r.remote(t, "/f.md"); ok != (where == "iCloud") || notSynced(res) != "/f.md" {
			t.Errorf("%s: uploaded = %v, %+v", where, ok, res)
		}
	}
}
