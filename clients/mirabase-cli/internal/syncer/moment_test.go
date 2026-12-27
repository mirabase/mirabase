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
	for i := range 60 {
		write(t, filepath.Join(r.dir, "0before", fmt.Sprintf("%d.md", i)), fmt.Sprint("before ", i))
		write(t, filepath.Join(r.dir, "zafter", fmt.Sprintf("%d.md", i)), fmt.Sprint("after ", i))
	}
}

// eventuallySoon waits for f without a pause. It gives up in the end, and the test then says what is wrong.
func eventuallySoon(f func() bool) {
	for end := time.Now().Add(15 * time.Second); !f() && time.Now().Before(end); time.Sleep(50 * time.Microsecond) {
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
			isFile := func() bool { n, ok := w.Info("/f.md"); return ok && n.Kind == workspace.KindFile }
			var wg sync.WaitGroup
			if c.twice {
				// The deletion is sent, and then the file is back, and is something else once more while the scan runs.
				var once sync.Once
				w.Stale = func(ops []*journal.Op) bool {
					if slices.ContainsFunc(ops, func(op *journal.Op) bool { return op.Path == "/f.md" && op.Kind != journal.OpDelete }) {
						once.Do(func() {
							around(t, r)
							// The scan reads this one after /f.md, which leaves time to see what it found there.
							write(t, filepath.Join(r.dir, "g.bin"), strings.Repeat("0123456789abcdef", 2<<20))
							back()
							wg.Go(func() {
								eventuallySoon(isFile)
								toOther()
								eventuallySoon(func() bool { return !w.Pending("/f.md") })
								back()
							})
						})
					}
					return s.Stale(ops)
				}
			} else {
				around(t, r)
				wg.Go(func() {
					eventuallySoon(func() bool { _, ok := w.Info("/f.md"); return ok && !isFile() })
					back()
				})
			}
			if err := w.Start(context.Background()); err != nil {
				t.Fatal(err)
			}
			res, _ := timedDrain(t, w)
			wg.Wait()
			if res.Pending > 0 || notSynced(res) != "" {
				t.Errorf("%+v", res)
			}
			w.Close()
			// With c.twice the file can be back only after the run has uploaded the folder that it found.
			in, _ := r.remote(t, "/f.md/in.md")
			if got, _ := r.remote(t, "/f.md"); got != "my text" && !(c.twice && in == "in") {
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
	if err := w.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	var done atomic.Bool
	var made atomic.Int32
	var wg sync.WaitGroup
	wg.Go(func() {
		for !done.Load() {
			name := fmt.Sprintf("part-%d.o", made.Add(1))
			p := filepath.Join(r.dir, "build", name)
			write(t, p, name)
			eventuallySoon(func() bool { _, ok := w.Info("/build/" + name); return ok || done.Load() })
			os.Remove(p)
		}
	})
	res, took := timedDrain(t, w)
	done.Store(true)
	wg.Wait()
	if res.TimedOut || res.Pending > 0 || notSynced(res) != "" {
		t.Errorf("after %v and %d files: %+v", took, made.Load(), res)
	}
	r.there(t, "/build/main.o", "/zafter/59.md")
}

// A file that gets another name while the scan reads it is found under that one.
func TestFileThatIsRenamedDuringTheScan(t *testing.T) {
	r := newRig(t)
	around(t, r)
	write(t, filepath.Join(r.dir, "f.md"), "text")
	w, _ := r.open(t)
	defer w.Close()
	if err := w.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	wg.Go(func() {
		eventuallySoon(func() bool { _, ok := w.Info("/f.md"); return ok })
		if err := os.Rename(filepath.Join(r.dir, "f.md"), filepath.Join(r.dir, "0before", "f.md")); err != nil {
			t.Error(err)
		}
	})
	res, _ := timedDrain(t, w)
	wg.Wait()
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
	if err := w.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	var done atomic.Bool
	var wg sync.WaitGroup
	wg.Go(func() {
		for i := 0; !done.Load(); i++ {
			name := fmt.Sprintf("log-%d", i)
			write(t, filepath.Join(r.dir, name), "first")
			eventuallySoon(func() bool { _, ok := w.Info("/" + name); return ok || done.Load() })
			replace(t, filepath.Join(r.dir, name), "second")
		}
	})
	res, took := timedDrain(t, w)
	done.Store(true)
	wg.Wait()
	if res.TimedOut || res.Pending > 0 || !strings.HasPrefix(notSynced(res), "/log-") {
		t.Errorf("after %v: %+v", took, res)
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
