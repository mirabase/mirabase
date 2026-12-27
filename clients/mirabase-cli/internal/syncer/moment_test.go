package syncer_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
)

// around puts files into folders that a scan reads before and after the others, so that these can change meanwhile.
func around(t *testing.T, r *rig) {
	t.Helper()
	for i := range 5 {
		write(t, filepath.Join(r.dir, "0before", fmt.Sprintf("%d.md", i)), fmt.Sprint("before ", i))
		write(t, filepath.Join(r.dir, "zafter", fmt.Sprintf("%d.md", i)), fmt.Sprint("after ", i))
	}
}

// eventuallySoon waits for f without a pause. It gives up in the end, and the test then says what is wrong.
func eventuallySoon(f func() bool) {
	for end := time.Now().Add(15 * time.Second); !f() && time.Now().Before(end); time.Sleep(50 * time.Microsecond) {
	}
}

// scanContext runs step whenever a cycle asks whether it has to stop. A scan does so before it looks at the next path,
// and once more when it is done.
type scanContext struct {
	context.Context
	step func()
}

func (c scanContext) Err() error {
	c.step()
	return c.Context.Err()
}

// duringScans makes the cycles of a drain of w call step between two paths of a scan. What step changes then changes at
// that point of the scan, however the machine schedules the test. By then the uploader has nothing to send or waits for
// the scan: a write that it holds just when the scan ends is not taken back until the next one.
func duringScans(w *workspace.Workspace, step func()) {
	var mu sync.Mutex
	var uploaderWaits atomic.Bool
	in := func(ctx context.Context) context.Context {
		return scanContext{ctx, func() {
			mu.Lock()
			defer mu.Unlock()
			eventuallySoon(func() bool { return uploaderWaits.Load() || w.PendingCount() == 0 })
			step()
		}}
	}
	cycle, rescan := w.BeforeDrain, w.Rescan
	w.BeforeDrain = func(ctx context.Context) { cycle(in(ctx)) }
	w.Rescan = func(ctx context.Context, ops []*journal.Op) error {
		if len(ops) > 0 { // It is the uploader that asks.
			uploaderWaits.Store(true)
			defer uploaderWaits.Store(false)
		}
		return rescan(in(ctx), ops)
	}
}

// A file can be a link or a folder for a moment, as when `git switch` goes to another branch and back. Its deletion is
// then on its way, and the file that is back is new, not one that the Space had and somebody deleted there.
func TestFileThatIsSomethingElseForAMoment(t *testing.T) {
	for _, c := range []struct {
		kind  string
		twice bool // The scan that finds the file again is too late as well.
		isNew bool // The Space has never had the file.
	}{{"link", false, false}, {"folder", false, false}, {"link", true, false}, {"folder", true, false}, {"link", false, true}, {"folder", false, true}} {
		t.Run(fmt.Sprintf("%s, twice %v, new %v", c.kind, c.twice, c.isNew), func(t *testing.T) {
			r := newRig(t)
			p, own, other := filepath.Join(r.dir, "f.md"), filepath.Join(t.TempDir(), "own"), filepath.Join(t.TempDir(), "other")
			write(t, filepath.Join(r.dir, "a.md"), "a")
			write(t, p, "my text")
			old := time.Now().Add(-time.Hour)
			os.Chtimes(p, old, old)
			if c.kind == "link" {
				link(t, "a.md", other)
			} else {
				write(t, filepath.Join(other, "in.md"), "in")
			}
			toOther := func() {
				if err := errors.Join(os.Rename(p, own), os.Rename(other, p)); err != nil {
					t.Error(err)
				}
			}
			back := func() {
				if err := errors.Join(os.Rename(p, other), os.Rename(own, p)); err != nil {
					t.Error(err)
				}
			}
			if c.isNew {
				os.Rename(p, own)
				r.once(t)
				os.Rename(other, p)
			} else {
				r.once(t)
				toOther()
			}

			w, s := r.open(t)
			defer w.Close()
			around(t, r)
			found := func(kind workspace.Kind) func() bool {
				return func() bool { n, ok := w.Info("/f.md"); return ok && n.Kind == kind }
			}
			// The write of the file is taken back at the end of the scan. A scan writes a file in the place of a folder only
			// after it has looked at every path, so there the change comes later, and the next scan finds the folder.
			foundOther, tooLate := found(workspace.KindSymlink), func() bool { return !w.Pending("/f.md") }
			if c.kind == "folder" {
				foundOther = func() bool { _, ok := w.Info("/f.md/in.md"); return ok }
				tooLate = foundOther
			}
			// What happens during the scans, each at the first point where the scan is that far.
			type moment struct {
				when func() bool
				do   func()
			}
			var mu sync.Mutex
			var moments []moment
			if c.twice {
				// The deletion is sent, and then the file is back, and is something else once more while the scan runs.
				var once sync.Once
				w.Stale = func(ops []*journal.Op) bool {
					if slices.ContainsFunc(ops, func(op *journal.Op) bool { return op.Path == "/f.md" && op.Kind != journal.OpDelete }) {
						once.Do(func() {
							back()
							mu.Lock()
							defer mu.Unlock()
							moments = []moment{{found(workspace.KindFile), toOther}, {tooLate, back}}
						})
					}
					return s.Stale(ops)
				}
			} else {
				moments = []moment{{foundOther, back}}
			}
			duringScans(w, func() {
				mu.Lock()
				defer mu.Unlock()
				if len(moments) > 0 && moments[0].when() {
					moments[0].do()
					moments = moments[1:]
				}
			})
			if err := w.Start(context.Background()); err != nil {
				t.Fatal(err)
			}
			res, _ := timedDrain(t, w)
			w.Close()
			if res.Pending > 0 || notSynced(res) != "" || len(moments) > 0 {
				t.Errorf("%d moments did not come, %+v", len(moments), res)
			}
			if got, _ := r.remote(t, "/f.md"); got != "my text" {
				t.Errorf("the run ended without the file in the Space: %q", got)
			}
			for range 2 {
				r.held(t, "")
				if b, err := os.ReadFile(p); err != nil || string(b) != "my text" {
					t.Errorf("here %q, %v", b, err)
				}
				if got, _ := r.remote(t, "/f.md"); got != "my text" {
					t.Errorf("in the Space %q", got)
				}
			}
			if left := conflictCopies(t, r.dir); len(left) > 0 {
				t.Error(left)
			}
		})
	}
}

// A program that makes files and deletes them at once does not keep a run from ending, and the run does not name them.
func TestRunEndsBesideFilesThatAreHereForAMoment(t *testing.T) {
	r := newRig(t)
	around(t, r)
	r.once(t)
	os.RemoveAll(filepath.Join(r.dir, "zafter"))
	around(t, r)
	write(t, filepath.Join(r.dir, "build", "main.o"), "x")
	w, _ := r.open(t)
	defer w.Close()
	made := 0
	add := func() {
		made++
		write(t, filepath.Join(r.dir, "build", fmt.Sprintf("part-%d.o", made)), fmt.Sprint(made))
	}
	add()
	duringScans(w, func() {
		name := fmt.Sprintf("part-%d.o", made)
		if _, ok := w.Info("/build/" + name); ok {
			os.Remove(filepath.Join(r.dir, "build", name))
			add()
		}
	})
	if err := w.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	res, took := timedDrain(t, w)
	if res.TimedOut || res.Pending > 0 || notSynced(res) != "" || made < 2 {
		t.Errorf("after %v and %d files: %+v", took, made, res)
	}
	r.there(t, "/build/main.o", "/zafter/4.md")
}

// A file that gets another name while the scan reads it is found under that one.
func TestFileThatIsRenamedDuringTheScan(t *testing.T) {
	r := newRig(t)
	around(t, r)
	write(t, filepath.Join(r.dir, "f.md"), "text")
	w, _ := r.open(t)
	defer w.Close()
	renamed := false
	duringScans(w, func() {
		if _, ok := w.Info("/f.md"); ok && !renamed {
			renamed = true
			if err := os.Rename(filepath.Join(r.dir, "f.md"), filepath.Join(r.dir, "0before", "f.md")); err != nil {
				t.Error(err)
			}
		}
	})
	if err := w.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	res, _ := timedDrain(t, w)
	if notSynced(res) != "" {
		t.Errorf("%+v", res)
	}
	r.there(t, "/0before/f.md")
	r.gone(t, "/f.md")
}

// A run also ends beside a program that changes another file during each scan, and then names one that is not up.
func TestRunEndsBesideAProgramThatChangesOneFileAfterTheOther(t *testing.T) {
	r := newRig(t)
	around(t, r)
	w, _ := r.open(t)
	defer w.Close()
	last := 0
	log := func(i int) string { return fmt.Sprintf("log-%d", i) }
	write(t, filepath.Join(r.dir, log(last)), "first")
	duringScans(w, func() {
		if _, ok := w.Info("/" + log(last)); ok {
			replace(t, filepath.Join(r.dir, log(last)), "second")
			last++
			write(t, filepath.Join(r.dir, log(last)), "first") // The next scan finds this one.
		}
	})
	if err := w.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	res, took := timedDrain(t, w)
	if res.TimedOut || res.Pending > 0 || last == 0 || notSynced(res) != "/"+log(last-1) {
		t.Fatalf("after %v and %d files: %+v", took, last, res)
	}
	r.gone(t, "/"+log(last-1))
	for i := range last - 1 {
		if got, _ := r.remote(t, "/"+log(i)); got != "second" {
			t.Errorf("%s in the Space: %q", log(i), got)
		}
	}
}

// The uploader can ask for a scan because of a write that the scan it waited for has taken back. That needs no other scan,
// which would also start the count of the rounds anew and forget what the last one named.
func TestNoScanForAWriteThatWasTakenBack(t *testing.T) {
	r := newRig(t)
	p := filepath.Join(r.dir, "f.md")
	write(t, p, "first")
	write(t, filepath.Join(r.dir, "g.md"), "g")
	w, s := r.open(t) // Not started, so that nothing is sent.
	defer w.Close()
	var op *journal.Op
	err := s.Cycle(scanContext{context.Background(), func() {
		if n, ok := w.Info("/f.md"); ok && op == nil {
			op = &journal.Op{Seq: 1, Kind: journal.OpPut, Path: "/f.md", SHA256: n.SHA}
			replace(t, p, "second")
		}
	}})
	if err != nil || op == nil || w.Pending("/f.md") || !w.Pending("/g.md") {
		t.Fatalf("the scan did not take back the write %+v, %v", op, err)
	}
	if err := s.Rescan(context.Background(), []*journal.Op{op}); err != nil || w.Pending("/f.md") {
		t.Errorf("another scan has run, %v", err)
	}
	if err := s.Cycle(context.Background()); err != nil || !w.Pending("/f.md") {
		t.Errorf("the next scan did not find the file, %v", err)
	}
}

// A file that is moved to where the rules leave it out while it is read, and gets other content there, is not sent, also
// when it is deleted there and a new file has its name.
func TestContentWrittenWhereTheRulesLeaveItOutIsNotSent(t *testing.T) {
	const size = 12 << 20 // Read in more than one step, and sent in one request.
	r, b := newBetween(t)
	r.rules(t, "private/\n")
	p, hidden := filepath.Join(r.dir, "live.bin"), filepath.Join(r.dir, "private", "x.bin")
	if err := os.Mkdir(filepath.Dir(hidden), 0o755); err != nil {
		t.Fatal(err)
	}
	version := func(i int) string { return fmt.Sprintf("version %d", i) + strings.Repeat(".", size) }
	write(t, p, version(0))
	var leaked atomic.Bool
	b.run(func(_ http.ResponseWriter, q *http.Request) bool {
		body, _ := io.ReadAll(q.Body)
		q.Body = io.NopCloser(bytes.NewReader(body))
		if bytes.Contains(body, []byte("secret")) {
			leaked.Store(true)
		}
		return false
	})
	w, s := r.open(t)
	defer w.Close()
	var once, moved sync.Once
	var wg sync.WaitGroup
	w.Stale = func(ops []*journal.Op) bool {
		if len(ops) > 0 && ops[0].Path == "/live.bin" {
			once.Do(func() {
				replace(t, p, version(1)) // The next scan keeps the file open.
				wg.Go(func() {
					eventuallySoon(func() bool {
						copies, _ := filepath.Glob(filepath.Join(r.state, "*", "tmp", "in-*"))
						return len(copies) > 0
					})
					moved.Do(func() {
						f, err := os.OpenFile(p, os.O_WRONLY, 0)
						if err != nil {
							t.Error(err)
							return
						}
						err = os.Rename(p, hidden)
						_, werr := f.WriteAt([]byte("secret"), size)
						if err := errors.Join(err, werr, f.Close(), os.Remove(hidden)); err != nil {
							t.Error(err)
						}
						replace(t, p, version(2))
					})
				})
			})
		}
		return s.Stale(ops)
	}
	if err := errors.Join(w.Start(context.Background()), s.Cycle(context.Background())); err != nil {
		t.Fatal(err)
	}
	res, _ := timedDrain(t, w)
	wg.Wait()
	if leaked.Load() || notSynced(res) != "" || res.Pending > 0 {
		t.Errorf("sent %v, %+v", leaked.Load(), res)
	}
	if got, _ := r.remote(t, "/live.bin"); got != version(2) {
		t.Errorf("in the Space %.20q", got)
	}
}

// The server can take the deletion of a file and then refuse the link in its place. The file is new when it is back.
func TestFileThatIsBackAfterARefusedLink(t *testing.T) {
	r, b := newBetween(t)
	p, own := filepath.Join(r.dir, "f.md"), filepath.Join(t.TempDir(), "own")
	write(t, p, "my text")
	old := time.Now().Add(-time.Hour)
	os.Chtimes(p, old, old)
	r.once(t)
	if err := os.Rename(p, own); err != nil {
		t.Fatal(err)
	}
	link(t, "a.md", p)
	b.run(func(w http.ResponseWriter, q *http.Request) bool {
		body, _ := io.ReadAll(q.Body)
		q.Body = io.NopCloser(bytes.NewReader(body))
		if q.Method == "GET" || !bytes.Contains(body, []byte("symlink")) {
			return false
		}
		refused(w, 403, "forbidden")
		return true
	})
	if res, _ := r.once(t); failedPaths(res) != "/f.md" {
		t.Fatalf("%+v", res)
	}
	r.gone(t, "/f.md")
	if err := errors.Join(os.Remove(p), os.Rename(own, p)); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		r.held(t, "")
		if got, _ := r.remote(t, "/f.md"); got != "my text" || read(t, p) != "my text" {
			t.Errorf("in the Space %q", got)
		}
	}
}
