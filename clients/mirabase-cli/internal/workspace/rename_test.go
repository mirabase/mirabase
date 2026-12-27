package workspace_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
	"github.com/mirabase/mirabase/clients/mirabase-cli/test/fakeserver"
)

func readMounted(t *testing.T, w *workspace.Workspace, p string) string {
	t.Helper()
	f, err := w.Open(context.Background(), p, os.O_RDONLY)
	if err != nil {
		t.Fatal(p, err)
	}
	defer f.Close()
	b := make([]byte, 100)
	n, err := f.ReadAt(context.Background(), b, 0)
	if err != nil && !errors.Is(err, io.EOF) {
		t.Fatal(p, err)
	}
	return string(b[:n])
}

// A path of the branch that is renamed to an ignored name, as an editor does for a backup, moves to the local store. A
// link that an earlier rename left at that name is replaced as rename(2) does it, and never written through.
func TestRenameToAnIgnoredNameDoesNotFollowLinks(t *testing.T) {
	ctx := context.Background()
	r := newRig(t)
	outside := t.TempDir()
	own := filepath.Join(outside, "own.txt")
	if err := os.WriteFile(own, []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	w := r.open(t)
	defer w.Close()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}

	must(w.Symlink(own, "/notes.md"))
	must(w.Rename(ctx, "/notes.md", "/notes.md~", false))
	save(t, w, "/notes.md", "from the branch")
	must(w.Rename(ctx, "/notes.md", "/notes.md~", false))
	if got := readMounted(t, w, "/notes.md~"); got != "from the branch" {
		t.Errorf("notes.md~ = %q", got)
	}
	if b, err := os.ReadFile(own); err != nil || string(b) != "mine" {
		t.Errorf("the target of the link = %q, %v", b, err)
	}

	must(w.Mkdir("/node_modules"))
	must(w.Symlink(outside, "/docs"))
	must(w.Rename(ctx, "/docs", "/node_modules/docs", false))
	must(w.Mkdir("/docs"))
	save(t, w, "/docs/x.txt", "from the branch")
	if err := w.Rename(ctx, "/docs", "/node_modules/docs", false); err != syscall.ENOTDIR {
		t.Errorf("renaming a directory onto a link = %v, want ENOTDIR", err)
	}
	if ents, _ := os.ReadDir(outside); len(ents) != 1 {
		t.Errorf("written through the link: %v", ents)
	}
	must(w.Unlink("/node_modules/docs"))
	must(w.Rename(ctx, "/docs", "/node_modules/docs", false))
	if got := readMounted(t, w, "/node_modules/docs/x.txt"); got != "from the branch" {
		t.Errorf("node_modules/docs/x.txt = %q", got)
	}
	drain(t, w)
	if left, _ := filepath.Glob(filepath.Join(r.state, "move-*")); len(left) != 0 {
		t.Errorf("left behind: %v", left)
	}
}

// A link in the local store, under a name that a rule left out once and that is a folder of the branch now, is not
// followed to what is left out in that folder.
func TestLinkInTheLocalStoreUnderAFolderOfTheBranch(t *testing.T) {
	ctx := context.Background()
	r := newRig(t)
	outside := t.TempDir()
	own := filepath.Join(outside, ".env")
	if err := os.WriteFile(own, []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	w := r.open(t)
	defer w.Close()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	save(t, w, "/.mirabaseignore", "docs\n")
	must(w.Symlink(outside, "/docs"))
	save(t, w, "/.mirabaseignore", "other\n")
	must(w.Mkdir("/docs"))
	save(t, w, "/docs/plan.md", "plan")

	if a, err := w.Stat(ctx, "/docs/.env"); err != syscall.ENOENT {
		t.Errorf("stat = %+v, %v", a, err)
	}
	if err := w.Unlink("/docs/.env"); err != syscall.ENOENT {
		t.Errorf("unlink = %v", err)
	}
	if err := w.Truncate(ctx, "/docs/.env", 0); err != syscall.ENOENT {
		t.Errorf("truncate = %v", err)
	}
	if err := w.Rename(ctx, "/docs/.env", "/docs/env.txt", false); err != syscall.ENOENT {
		t.Errorf("rename to the branch = %v", err)
	}
	if err := w.Mkdir("/docs/node_modules"); err == nil {
		t.Error("a directory was made")
	}
	if f, err := w.Create(ctx, "/docs/.env", 0o600, os.O_RDWR); err == nil {
		f.Close()
		t.Error("a file was created")
	}
	if err := w.Rename(ctx, "/docs/plan.md", "/docs/plan.md~", false); err == nil {
		t.Error("a file of the branch was moved")
	}
	ents, _ := os.ReadDir(outside)
	if b, err := os.ReadFile(own); len(ents) != 1 || err != nil || string(b) != "mine" {
		t.Errorf("outside: %v, .env = %q, %v", ents, b, err)
	}
	if got := readMounted(t, w, "/docs/plan.md"); got != "plan" {
		t.Errorf("plan.md = %q", got)
	}
}

// have fails the test unless each path of the mount has the text that want gives it, "" for no file there. A path counts
// only if its folder lists it.
func have(t *testing.T, w *workspace.Workspace, want map[string]string) {
	t.Helper()
	for p, text := range want {
		dir, name := filepath.Split(p)
		ents, _ := w.ReadDir(filepath.Clean(dir))
		if listed := slices.ContainsFunc(ents, func(e workspace.DirEnt) bool { return e.Name == name }); listed != (text != "") {
			t.Errorf("%s: listed %v, want %q", p, listed, text)
		} else if text != "" {
			if got := readMounted(t, w, p); got != text {
				t.Errorf("%s = %q, want %q", p, got, text)
			}
		}
	}
}

func folder(t *testing.T, w *workspace.Workspace, p string, files map[string]string) {
	t.Helper()
	if err := w.Mkdir(p); err != nil {
		t.Fatal(p, err)
	}
	for name, text := range files {
		if dir := filepath.Dir(name); dir != "." {
			if err := w.Mkdir(p + "/" + dir); err != nil && err != syscall.EEXIST {
				t.Fatal(err)
			}
		}
		save(t, w, p+"/"+name, text)
	}
}

// Programs replace a folder in two moves: the old one to a name that the rules leave out, then the new one into its place.
// What the rules leave out in the old folder goes along with it, and does not stay behind in the way of the new one.
func TestReplacingAFolderKeepsWhatIsLeftOutInBoth(t *testing.T) {
	ctx := context.Background()
	r := newRig(t)
	w := r.open(t)
	defer w.Close()
	files := func(of string) map[string]string {
		return map[string]string{"index.html": of, ".env": of + " env", ".git/config": of + " git", "sub/a.md": of + " a", "sub/.env": of + " sub"}
	}
	at := func(dir, of string) map[string]string {
		out := map[string]string{}
		for p, text := range files(of) {
			out[dir+"/"+p] = text
		}
		return out
	}
	folder(t, w, "/site", files("old"))
	drain(t, w)
	folder(t, w, "/site-new.tmp", files("new"))
	for _, m := range [][2]string{{"/site", "/site-old.tmp"}, {"/site-new.tmp", "/site"}} {
		if err := w.Rename(ctx, m[0], m[1], false); err != nil {
			t.Fatal(m, err)
		}
		have(t, w, map[string]string{m[0]: ""})
	}
	have(t, w, at("/site", "new"))
	have(t, w, at("/site-old.tmp", "old"))
	drain(t, w)
	if got := r.read(t, "/site/sub/a.md"); got != "new a" {
		t.Errorf("sub/a.md in the Space: %q", got)
	}
	for _, p := range []string{"/site/.env", "/site/sub/.env", "/site/.git/config", "/site-old.tmp"} {
		if _, err := r.c.StatTree(ctx, "s", r.branch, p); api.StatusOf(err) != http.StatusNotFound {
			t.Errorf("%s in the Space: %v", p, err)
		}
	}
	// And back.
	for _, m := range [][2]string{{"/site", "/site-new.tmp"}, {"/site-old.tmp", "/site"}} {
		if err := w.Rename(ctx, m[0], m[1], false); err != nil {
			t.Fatal(m, err)
		}
	}
	have(t, w, at("/site", "old"))
	have(t, w, at("/site-new.tmp", "new"))
}

// A folder that moves to a left-out name before it is uploaded takes the writes that wait in it out of the queue.
func TestRenameToAnIgnoredNameBeforeTheUpload(t *testing.T) {
	ctx := context.Background()
	r := newRig(t)
	w := r.open(t)
	defer w.Close()
	folder(t, w, "/there", map[string]string{"old.md": "old"})
	drain(t, w)
	folder(t, w, "/new", map[string]string{"a.md": "a", "sub/b.md": "b", ".env": "env"})
	folder(t, w, "/there/in", map[string]string{"c.md": "c"})
	folder(t, w, "/other", map[string]string{"d.md": "d"})
	for _, p := range []string{"/new", "/there"} {
		if err := w.Rename(ctx, p, p+".tmp", false); err != nil {
			t.Fatal(p, err)
		}
	}
	drain(t, w)
	for _, p := range []string{"/new", "/there"} {
		if _, err := r.c.StatTree(ctx, "s", r.branch, p); api.StatusOf(err) != http.StatusNotFound {
			t.Errorf("%s in the Space: %v", p, err)
		}
	}
	if got := r.read(t, "/other/d.md"); got != "d" {
		t.Errorf("another folder: %q", got)
	}
	have(t, w, map[string]string{"/new": "", "/there": "", "/new.tmp/a.md": "a", "/new.tmp/sub/b.md": "b", "/new.tmp/.env": "env",
		"/there.tmp/old.md": "old", "/there.tmp/in/c.md": "c"})
}

// rename(2) replaces an empty folder only, and only by a folder. That holds in every direction between the branch and the
// local store, also when all that a folder holds is left out, and nothing moves when it is refused.
func TestRenameOntoWhatIsThere(t *testing.T) {
	ctx := context.Background()
	r := newRig(t)
	w := r.open(t)
	defer w.Close()
	for i, from := range []string{"/from%d", "/from%d.tmp"} {
		for j, to := range []string{"/to%d", "/to%d.tmp"} {
			from, to := fmt.Sprintf(from, 2*i+j), fmt.Sprintf(to, 2*i+j)
			folder(t, w, from, map[string]string{"a.md": "a", ".env": "from"})
			save(t, w, from+"-file"+filepath.Ext(from), "file")
			for _, inside := range []string{"b.md", ".env"} {
				folder(t, w, to, map[string]string{inside: "to"})
				if err := w.Rename(ctx, from, to, false); err != syscall.ENOTEMPTY {
					t.Errorf("%s onto %s with %s = %v, want ENOTEMPTY", from, to, inside, err)
				}
				if err := w.Rename(ctx, from, to, true); err != syscall.EEXIST {
					t.Errorf("%s onto %s, not replacing = %v, want EEXIST", from, to, err)
				}
				have(t, w, map[string]string{from + "/a.md": "a", from + "/.env": "from", to + "/" + inside: "to"})
				if err := w.Unlink(to + "/" + inside); err != nil {
					t.Fatal(err)
				}
				if err := w.Rmdir(to); err != nil {
					t.Fatal(to, err)
				}
			}
			folder(t, w, to, nil)
			if err := w.Rename(ctx, from+"-file"+filepath.Ext(from), to, false); err != syscall.EISDIR {
				t.Errorf("a file onto the folder %s = %v, want EISDIR", to, err)
			}
			if err := w.Rename(ctx, from, to, false); err != nil {
				t.Errorf("%s onto the empty %s = %v", from, to, err)
			}
			have(t, w, map[string]string{from: "", to + "/a.md": "a", to + "/.env": "from"})
			file := from + "-file" + filepath.Ext(from)
			if err := w.Rename(ctx, to, file, false); err != syscall.ENOTDIR {
				t.Errorf("%s onto a file = %v, want ENOTDIR", to, err)
			}
			have(t, w, map[string]string{file: "file", to + "/a.md": "a", to + "/.env": "from"})
			save(t, w, to+"-file"+filepath.Ext(to), "old")
			if err := w.Rename(ctx, file, to+"-file"+filepath.Ext(to), false); err != nil {
				t.Error(err)
			}
			have(t, w, map[string]string{file: "", to + "-file" + filepath.Ext(to): "file"})
		}
	}
	if res := drain(t, w); res.Pending > 0 || len(res.Failed) > 0 {
		t.Fatalf("%+v", res)
	}
}

// Another machine deletes a folder, and what the rules leave out in it stays in the local store under its name. A folder
// that takes the name never overwrites that: it goes in next to it, or not at all.
func TestRenameOntoTheNameOfAFolderThatIsGone(t *testing.T) {
	ctx := context.Background()
	for _, from := range []string{"/new", "/new.tmp"} {
		r := newRig(t)
		w := r.open(t)
		defer w.Close()
		folder(t, w, "/site", map[string]string{".env": "old", "sub/a.secret~": "old"})
		if err := w.RemovePath("/site"); err != nil {
			t.Fatal(err)
		}
		folder(t, w, from, map[string]string{"a.md": "a", ".env": "new", "sub/b.md": "b", "sub/c~": "c"})
		if err := w.Rename(ctx, from, "/site", false); err != syscall.ENOTEMPTY {
			t.Errorf("%s = %v, want ENOTEMPTY", from, err)
		}
		have(t, w, map[string]string{from + "/a.md": "a", from + "/.env": "new", from + "/sub/c~": "c", "/site": ""})
		if err := w.Unlink(from + "/.env"); err != nil {
			t.Fatal(err)
		}
		if err := w.Rename(ctx, from, "/site", false); err != nil {
			t.Fatal(err)
		}
		have(t, w, map[string]string{"/site/a.md": "a", "/site/.env": "old", "/site/sub/b.md": "b", "/site/sub/c~": "c", "/site/sub/a.secret~": "old", from: ""})
	}
}

// A rule for one folder does not hold under another name. Such a folder cannot move as a whole: mv then copies file by
// file, and nothing is left where the mount does not show it.
func TestRenameAcrossARuleForOneFolder(t *testing.T) {
	ctx := context.Background()
	r := newRig(t)
	w := r.open(t)
	defer w.Close()
	save(t, w, "/.mirabaseignore", "/docs/private/\n/docs/*.log\n")
	folder(t, w, "/docs", map[string]string{"a.md": "a", "private/b.md": "b"})
	folder(t, w, "/logs", map[string]string{"c.log": "c"})
	for _, m := range [][2]string{{"/docs", "/papers"}, {"/logs", "/docs/logs"}} {
		if err := w.Rename(ctx, m[0], m[1], false); (err == syscall.EXDEV) != (m[0] == "/docs") {
			t.Errorf("%v = %v", m, err)
		}
	}
	have(t, w, map[string]string{"/docs/a.md": "a", "/docs/private/b.md": "b", "/docs/logs/c.log": "c", "/papers": ""})
	for _, p := range []string{"/docs/a.md", "/docs/private/b.md", "/docs/logs/c.log"} {
		if err := w.Unlink(p); err != nil {
			t.Fatal(err)
		}
	}
	for _, p := range []string{"/docs/private", "/docs/logs", "/docs"} {
		if err := w.Rmdir(p); err != nil {
			t.Fatal(p, err)
		}
	}
	folder(t, w, "/logs", map[string]string{"c.log": "c"})
	if err := w.Rename(ctx, "/logs", "/docs", false); err != syscall.EXDEV {
		t.Errorf("a file that is left out under the new name only = %v, want EXDEV", err)
	}
	have(t, w, map[string]string{"/logs/c.log": "c", "/docs": ""})
}

// A rename out of the local store that fails half way puts back what it has moved and takes out what it has copied.
func TestRenameThatFailsHalfWay(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root may write anywhere")
	}
	ctx := context.Background()
	r := newRig(t)
	w := r.open(t)
	defer w.Close()
	folder(t, w, "/new.tmp", map[string]string{"a.md": "a", ".env": "env", "sub/b.md": "b", "sub/.env": "sub env"})
	sub := filepath.Join(r.state, "local", "new.tmp", "sub")
	if err := os.Chmod(sub, 0o500); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(sub, 0o700)
	if err := w.Rename(ctx, "/new.tmp", "/site", false); err != syscall.EACCES {
		t.Fatalf("rename = %v, want EACCES", err)
	}
	all := map[string]string{"/a.md": "a", "/.env": "env", "/sub/b.md": "b", "/sub/.env": "sub env"}
	for p, text := range all {
		have(t, w, map[string]string{"/new.tmp" + p: text})
	}
	have(t, w, map[string]string{"/site": ""})
	if err := os.Chmod(sub, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := w.Rename(ctx, "/new.tmp", "/site", false); err != nil {
		t.Fatal(err)
	}
	for p, text := range all {
		have(t, w, map[string]string{"/site" + p: text})
	}
}

// A folder that is renamed before its upload takes the folders in it to the server. What happens to these afterwards is
// sent like any other change.
func TestFolderInAFolderRenamedBeforeTheUpload(t *testing.T) {
	ctx := context.Background()
	r := newRig(t)
	w := r.open(t)
	defer func() { w.Close() }()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	folder(t, w, "/b", map[string]string{"top.md": "top", "sub/f.md": "text", "deep/g.md": "g"})
	must(w.Mkdir("/b/deep/er"))
	must(w.Mkdir("/b/empty"))
	must(w.Rename(ctx, "/b", "/c", false))
	drain(t, w)
	must(w.Rename(ctx, "/c/sub", "/c/sub.tmp", false))
	must(w.Rmdir("/c/empty"))
	must(w.Rmdir("/c/deep/er"))
	drain(t, w)
	for range 2 {
		for _, p := range []string{"/c/sub", "/c/empty", "/c/deep/er"} {
			if _, err := r.c.StatTree(ctx, "s", r.branch, p); api.StatusOf(err) != http.StatusNotFound {
				t.Errorf("%s in the Space: %v", p, err)
			}
		}
		have(t, w, map[string]string{"/c/sub": "", "/c/empty": "", "/c/deep/er": "", "/c/sub.tmp/f.md": "text", "/c/deep/g.md": "g", "/c/top.md": "top"})
		w.Close()
		w = r.open(t)
	}
}

// The server has one name for A.md and a.md. A folder with both that comes out of the local store would lose one.
func TestRenameOfAFolderWithTwoNamesTheServerTakesForOne(t *testing.T) {
	ctx := context.Background()
	r := newRig(t)
	w := r.open(t)
	defer w.Close()
	const wide = "\uff41.md" // A Mac also keeps this one and a.md apart.
	folder(t, w, "/p.tmp", map[string]string{"a.md": "one", wide: "two", "z.md": "z"})
	if err := w.Rename(ctx, "/p.tmp", "/pub", false); err != syscall.EEXIST {
		t.Errorf("rename = %v, want EEXIST", err)
	}
	have(t, w, map[string]string{"/pub": "", "/p.tmp/a.md": "one", "/p.tmp/" + wide: "two", "/p.tmp/z.md": "z"})
	if err := w.Rename(ctx, "/p.tmp/"+wide, "/p.tmp/b.md", false); err != nil {
		t.Fatal(err)
	}
	if err := w.Rename(ctx, "/p.tmp", "/pub", false); err != nil {
		t.Error(err)
	}
	drain(t, w)
	have(t, w, map[string]string{"/p.tmp": "", "/pub/a.md": "one", "/pub/b.md": "two", "/pub/z.md": "z"})
}

// Something is written again, and then deleted or moved to a name that the rules leave out, while its first upload is
// under way or was lost on the way back. The Space has the first version by then, so the deletion has to be sent.
func TestDeleteOfWhatReachedTheServer(t *testing.T) {
	ctx := context.Background()
	for _, c := range []struct {
		name  string
		again bool // A second version waits.
		lost  bool // The server takes the first version, and the answer is lost.
		do    func(w *workspace.Workspace) error
	}{
		{"deleted while it is sent", true, false, func(w *workspace.Workspace) error { return w.Unlink("/x.md") }},
		{"moved while it is sent", true, false, func(w *workspace.Workspace) error { return w.Rename(ctx, "/x.md", "/x.md~", false) }},
		{"renamed while it is sent", true, false, func(w *workspace.Workspace) error { return w.Rename(ctx, "/x.md", "/y.md", false) }},
		{"deleted after a lost answer", false, true, func(w *workspace.Workspace) error { return w.Unlink("/x.md") }},
		{"moved after a lost answer", false, true, func(w *workspace.Workspace) error { return w.Rename(ctx, "/x.md", "/x.md~", false) }},
	} {
		for _, reopen := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s, reopen %v", c.name, reopen), func(t *testing.T) {
				fake := fakeserver.New(fakeserver.Options{Key: "k"})
				var hold atomic.Bool
				taken, answer := make(chan bool, 100), make(chan bool)
				r := newRigWith(t, http.HandlerFunc(func(rw http.ResponseWriter, q *http.Request) {
					if q.Method == "GET" || !hold.Load() {
						fake.ServeHTTP(rw, q)
						return
					}
					rec := httptest.NewRecorder()
					fake.ServeHTTP(rec, q)
					taken <- true
					if c.lost {
						rw.WriteHeader(http.StatusGatewayTimeout)
						return
					}
					<-answer
					maps.Copy(rw.Header(), rec.Header())
					rw.WriteHeader(rec.Code)
					rw.Write(rec.Body.Bytes())
				}))
				w := r.open(t)
				defer func() { w.Close() }()
				hold.Store(true)
				save(t, w, "/x.md", "one")
				<-taken
				if c.again {
					save(t, w, "/x.md", "two")
				}
				if reopen && c.lost {
					w.Close()
					w = r.open(t)
				}
				if c.lost {
					// The write waits for its next try.
					time.Sleep(100 * time.Millisecond)
				}
				if err := c.do(w); err != nil {
					t.Fatal(err)
				}
				hold.Store(false)
				if !c.lost {
					close(answer)
				}
				if reopen {
					w.Close()
					w = r.open(t)
				}
				drain(t, w)
				if _, err := r.c.StatTree(ctx, "s", r.branch, "/x.md"); api.StatusOf(err) != http.StatusNotFound {
					t.Errorf("in the Space: %v", err)
				}
				have(t, w, map[string]string{"/x.md": ""})
			})
		}
	}
}

// A sync writes something, deletes it and writes it again while the first write is under way, and then takes the last
// write back. The first one is no sign that the Space has it: the deletion still waits.
func TestWriteThatADeletionFollowsConfirmsNothing(t *testing.T) {
	const p = "/x.md"
	f, err := os.Create(filepath.Join(t.TempDir(), "x.md"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	f.WriteString("text")
	for name, put := range map[string]func(w *workspace.Workspace) (uint64, error){
		"file": func(w *workspace.Workspace) (uint64, error) {
			f.Seek(0, io.SeekStart)
			return w.PutFromFile(p, f, 0o644)
		},
		"link":   func(w *workspace.Workspace) (uint64, error) { return w.PutSymlink(p, "target") },
		"folder": func(w *workspace.Workspace) (uint64, error) { return w.PutDir(p) },
	} {
		t.Run(name, func(t *testing.T) {
			fake := fakeserver.New(fakeserver.Options{Key: "k"})
			taken, answer := make(chan bool, 1), make(chan bool)
			r := newRigWith(t, http.HandlerFunc(func(rw http.ResponseWriter, q *http.Request) {
				if strings.Contains(q.URL.Path, "/changes") {
					rw.WriteHeader(http.StatusServiceUnavailable) // The deletion is not in the change feed yet.
					return
				}
				if q.Method != "GET" && !strings.HasSuffix(q.URL.Path, "/branches") {
					select {
					case taken <- true:
						<-answer
					default:
					}
				}
				fake.ServeHTTP(rw, q)
			}))
			w := r.open(t)
			defer w.Close()
			_, err := put(w)
			<-taken
			err = errors.Join(err, w.RemovePath(p))
			last, perr := put(w)
			dropped, cerr := w.CancelQueued(func(op *journal.Op) bool { return op.Seq == last })
			if err := errors.Join(err, perr, cerr); err != nil || len(dropped) != 1 {
				t.Fatal(dropped, err)
			}
			close(answer)
			drain(t, w)
			if known, err := w.ForgetRefused(context.Background()); !known || err != nil {
				t.Fatal(known, err)
			}
			if n, ok := w.Info(p); ok {
				t.Errorf("the tree has %+v", n)
			}
			if seq, err := put(w); seq == 0 || err != nil {
				t.Errorf("written again: %d, %v", seq, err)
			}
			drain(t, w)
			if _, err := r.c.StatTree(context.Background(), "s", r.branch, p); err != nil {
				t.Errorf("in the Space: %v", err)
			}
		})
	}
}

// A folder is renamed while the first upload of a file in it is under way. The file is then moved to a name that the
// rules leave out, before the change feed tells the mount that the Space has it.
func TestFileInAFolderRenamedDuringItsUpload(t *testing.T) {
	ctx := context.Background()
	fake := fakeserver.New(fakeserver.Options{Key: "k"})
	var hold atomic.Bool
	taken, answer := make(chan bool, 100), make(chan bool)
	r := newRigWith(t, http.HandlerFunc(func(rw http.ResponseWriter, q *http.Request) {
		if hold.Load() && strings.Contains(q.URL.Path, "/changes") {
			rw.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if hold.Load() && q.Method != "GET" {
			select {
			case taken <- true:
			default:
			}
			<-answer
		}
		fake.ServeHTTP(rw, q)
	}))
	w := r.open(t)
	defer w.Close()
	if err := w.Mkdir("/b"); err != nil {
		t.Fatal(err)
	}
	drain(t, w)
	hold.Store(true)
	save(t, w, "/b/f.md", "text")
	<-taken
	if err := w.Rename(ctx, "/b", "/c", false); err != nil {
		t.Fatal(err)
	}
	close(answer)
	for w.PendingCount() > 0 {
		time.Sleep(time.Millisecond)
	}
	if err := w.Rename(ctx, "/c/f.md", "/c/f.md~", false); err != nil {
		t.Fatal(err)
	}
	hold.Store(false)
	drain(t, w)
	if _, err := r.c.StatTree(ctx, "s", r.branch, "/c/f.md"); api.StatusOf(err) != http.StatusNotFound {
		t.Errorf("in the Space: %v", err)
	}
	have(t, w, map[string]string{"/c/f.md": "", "/c/f.md~": "text"})
}
