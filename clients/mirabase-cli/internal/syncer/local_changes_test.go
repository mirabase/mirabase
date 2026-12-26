package syncer_test

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/test/fakeserver"
)

// A conflict on a name so long that no copy of it can be made is reported, and both versions stay where they are.
func TestConflictOnALongName(t *testing.T) {
	r := newRig(t)
	name := strings.Repeat("n", 250) + ".md"
	r.putRemote(t, "/"+name, "old\n")
	c := r.client(t, true)
	write(t, filepath.Join(r.dir, name), "mine\n")
	write(t, filepath.Join(r.dir, "a.md"), "a\n")
	r.putRemote(t, "/"+name, "theirs\n")
	res := c.next(t)
	want(t, "local", listing(t, r.dir), name+": mine", "a.md: a")
	want(t, "branch", r.branchListing(t), name+": theirs", "a.md: a")
	if got := notSynced(res); got != "/"+name {
		t.Errorf("not synced = %v", got)
	}
}

// One path that cannot be written here is reported and left alone on both sides, and the rest still syncs.
func TestPathThatCannotBeWritten(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root can write to a directory without permission")
	}
	r := newRig(t)
	if err := syscall.Mkfifo(filepath.Join(r.dir, "pipe"), 0o644); err != nil {
		t.Fatal(err)
	}
	closed := filepath.Join(r.dir, "closed")
	write(t, filepath.Join(closed, "own.md"), "mine\n")
	if err := os.Chmod(closed, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(closed, 0o755) })
	write(t, filepath.Join(r.dir, "a.md"), "a\n")
	r.putRemote(t, "/pipe", "a file\n")
	r.putRemote(t, "/closed/theirs.md", "theirs\n")
	r.putRemote(t, "/z.md", "z\n")
	c := r.client(t, false)
	if got := notSynced(c.next(t)); got != "/closed/theirs.md,/pipe" {
		t.Errorf("not synced = %s", got)
	}
	if got := read(t, filepath.Join(r.dir, "z.md")); got != "z\n" {
		t.Errorf("z.md = %q", got)
	}
	want(t, "branch", r.branchListing(t), "a.md: a", "closed/", "closed/own.md: mine", "closed/theirs.md: theirs", "pipe: a file", "z.md: z")

	// Once nothing is in the way, the paths are written.
	if err := os.Chmod(closed, 0o755); err != nil {
		t.Fatal(err)
	}
	remove(t, filepath.Join(r.dir, "pipe"))
	res := c.next(t)
	want(t, "local", listing(t, r.dir), "a.md: a", "closed/", "closed/own.md: mine", "closed/theirs.md: theirs", "pipe: a file", "z.md: z")
	if got := notSynced(res); got != "" {
		t.Errorf("not synced = %v", got)
	}
}

// during runs f when a file is downloaded, before the server answers.
type during struct {
	h http.Handler
	f atomic.Pointer[func(path string)]
}

func (d *during) run(f func(path string)) { d.f.Store(&f) }

func (d *during) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if p, f := r.URL.Query().Get("path"), d.f.Load(); f != nil && r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/files") {
		(*f)(p)
	}
	d.h.ServeHTTP(w, r)
}

// A change made here while the server's version downloads is not overwritten.
func TestChangeDuringADownload(t *testing.T) {
	h := &during{h: fakeserver.New(fakeserver.Options{Key: "k"})}
	r := newRigOn(t, h)
	r.putRemote(t, "/a.md", "old\n")
	c := r.client(t, false)
	r.putRemote(t, "/a.md", "theirs\n")
	r.putRemote(t, "/new.md", "theirs as well\n")
	h.run(func(p string) {
		write(t, filepath.Join(r.dir, filepath.FromSlash(p)), "mine\n")
	})
	if err := c.w.RefreshTree(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := c.s.Cycle(context.Background()); err != nil {
		t.Fatal(err)
	}
	h.f.Store(nil)
	want(t, "local", listing(t, r.dir), "a.md: mine", "new.md: mine")
	c.next(t)
	c.next(t)
	both := []string{"a (conflict).md: mine", "a.md: theirs", "new (conflict).md: mine", "new.md: theirs as well"}
	want(t, "local", listing(t, r.dir), both...)
	want(t, "branch", r.branchListing(t), both...)
}
