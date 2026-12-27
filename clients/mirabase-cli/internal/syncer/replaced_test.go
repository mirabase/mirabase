package syncer_test

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
)

// replace saves p as many programs do, by moving a new file over it.
func replace(t *testing.T, p, text string) {
	t.Helper()
	if err := errors.Join(os.WriteFile(p+".tmp", []byte(text), 0o644), os.Rename(p+".tmp", p)); err != nil {
		t.Error(err)
	}
}

// keepReplacing does so again and again until the test ends or stop is called.
func keepReplacing(t *testing.T, p string, every time.Duration, size int) (stop func()) {
	t.Helper()
	save := func(i int) { replace(t, p, fmt.Sprintf("version %d\n%s", i, strings.Repeat("x", size))) }
	save(0)
	done := make(chan struct{})
	var wg sync.WaitGroup
	wg.Go(func() {
		for i := 1; ; i++ {
			select {
			case <-done:
				return
			case <-time.After(every):
				save(i)
			}
		}
	})
	stop = sync.OnceFunc(func() { close(done); wg.Wait() })
	t.Cleanup(stop)
	return stop
}

// A program that saves a file all the time does not keep it out of the Space.
func TestOnceSendsAFileThatIsReplacedAllTheTime(t *testing.T) {
	for _, every := range []time.Duration{time.Millisecond, 10 * time.Millisecond, 50 * time.Millisecond} {
		r := newRig(t)
		for i := range 100 {
			write(t, filepath.Join(r.dir, fmt.Sprintf("n%d.md", i)), "note")
		}
		stop := keepReplacing(t, filepath.Join(r.dir, "0live.json"), every, 0)
		res, _ := r.once(t)
		stop()
		if got, ok := r.remote(t, "/0live.json"); !ok || notSynced(res) != "" {
			t.Errorf("every %v: in the Space %v (%q), %+v", every, ok, got, res)
		}
	}
}

// A file that stays under another name when it is replaced could have gone to where the rules leave it out, so what was
// read of it is not sent. When that happens each time, the run says so, and does not end as if everything was uploaded.
func TestOnceNamesAFileThatNeverHolds(t *testing.T) {
	r := newRig(t)
	p := filepath.Join(r.dir, "live.json")
	write(t, p, "version 0")
	write(t, filepath.Join(r.dir, "note.md"), "note")
	w, s := r.open(t)
	defer w.Close()
	var looks atomic.Int32
	w.Stale = func(ops []*journal.Op) bool {
		if slices.ContainsFunc(ops, func(op *journal.Op) bool { return op.Path == "/live.json" }) {
			os.Remove(p + "~")
			if err := os.Link(p, p+"~"); err != nil {
				t.Error(err)
			}
			replace(t, p, fmt.Sprintf("version %d", looks.Add(1)))
		}
		return s.Stale(ops)
	}
	if err := errors.Join(w.Start(context.Background()), s.Cycle(context.Background())); err != nil {
		t.Fatal(err)
	}
	res, took := timedDrain(t, w)
	if res.Pending > 0 || notSynced(res) != "/live.json" || s.Stats().Uploaded["/live.json"] {
		t.Errorf("after %v and %d looks, counted %v: %+v", took, looks.Load(), s.Stats().Uploaded, res)
	}
	r.gone(t, "/live.json")
	r.there(t, "/note.md")
	w.Close()
	if res, _ := r.once(t); notSynced(res) != "" {
		t.Errorf("after the program stopped: %+v", res)
	}
	r.there(t, "/live.json")
}

// While sync runs, new versions of such a file keep arriving, also when sending one takes longer than the next save.
func TestRunningSyncKeepsUpWithAFileThatIsReplaced(t *testing.T) {
	for name, c := range map[string]struct {
		every time.Duration
		size  int
	}{"small": {50 * time.Millisecond, 0}, "in parts": {700 * time.Millisecond, workspace.PutLimit}} {
		t.Run(name, func(t *testing.T) {
			r, b := newBetween(t)
			if c.size > 0 {
				b.run(func(w http.ResponseWriter, q *http.Request) bool {
					if strings.Contains(q.URL.Path, "/uploads") {
						time.Sleep(400 * time.Millisecond) // Several requests, so longer than between two saves.
					}
					return false
				})
			}
			keepReplacing(t, filepath.Join(r.dir, "live.json"), c.every, c.size)
			w, s := r.start(t)
			ctx, cancel := context.WithCancel(context.Background())
			var wg sync.WaitGroup
			wg.Go(func() { s.Run(ctx) })
			defer func() {
				cancel()
				wg.Wait()
				w.Close()
			}()
			versions := map[string]bool{}
			for end := time.Now().Add(20 * time.Second); len(versions) < 3; time.Sleep(20 * time.Millisecond) {
				if n, err := r.c.StatTree(ctx, "s", r.branch, "/live.json"); err == nil {
					versions[n.SHA256] = true
				} else if api.StatusOf(err) != http.StatusNotFound {
					t.Fatal(err)
				}
				if time.Now().After(end) {
					t.Fatalf("%d versions arrived in 20 s", len(versions))
				}
			}
		})
	}
}
