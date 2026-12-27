package syncer_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/syncer"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
	"github.com/mirabase/mirabase/clients/mirabase-cli/test/fakeserver"
)

// client is a sync of r.dir. next brings in what changed since: with restart in a new process, as sync --once does,
// otherwise in the running one.
type client struct {
	r       *rig
	w       *workspace.Workspace
	s       *syncer.Syncer
	restart bool
}

// eachMode runs f for a sync that is started again after each change, and for one that keeps running.
func eachMode(t *testing.T, f func(t *testing.T, restart bool)) {
	t.Helper()
	t.Run("once", func(t *testing.T) { f(t, true) })
	t.Run("running", func(t *testing.T) { f(t, false) })
}

func (r *rig) client(t *testing.T, restart bool) *client {
	t.Helper()
	c := &client{r: r, restart: restart}
	c.w, c.s = r.start(t)
	t.Cleanup(func() { c.w.Close() })
	r.drain(t, c.w)
	return c
}

func (c *client) next(t *testing.T) workspace.DrainResult {
	t.Helper()
	if c.restart {
		c.w.Close()
		c.w, c.s = c.r.start(t)
	} else {
		if err := c.w.RefreshTree(context.Background()); err != nil {
			t.Fatal(err)
		}
		// A cycle can meet a change that is just arriving. As in Run, the next one goes on.
		for i := 0; ; i++ {
			err := c.s.Cycle(context.Background())
			if err == nil {
				break
			}
			if i == 3 {
				t.Fatal(err)
			}
			time.Sleep(50 * time.Millisecond)
		}
	}
	return c.r.drain(t, c.w)
}

// ops changes the branch as another client does.
func (r *rig) ops(t *testing.T, ops ...api.TreeOp) {
	t.Helper()
	if err := r.c.TreeOps(context.Background(), "s", r.branch, ops, ""); err != nil {
		t.Fatal(err)
	}
}

func (r *rig) removeRemote(t *testing.T, p string) {
	t.Helper()
	r.ops(t, api.TreeOp{Op: "delete", Path: p, Recursive: true})
}

func (r *rig) linkRemote(t *testing.T, p, target string) {
	t.Helper()
	r.ops(t, api.TreeOp{Op: "symlink", Path: p, Target: target})
}

func link(t *testing.T, target, p string) {
	t.Helper()
	os.MkdirAll(filepath.Dir(p), 0o755)
	if err := os.Symlink(target, p); err != nil {
		t.Fatal(err)
	}
}

func remove(t *testing.T, p string) {
	t.Helper()
	if err := os.RemoveAll(p); err != nil {
		t.Fatal(err)
	}
}

var conflictLabel = regexp.MustCompile(`\(conflict [^)]*\)`)

// listing shows a directory, one path per line: "dir/", "file: content", "link -> target". The host and the time in the
// name of a conflict copy are left out. Links are not followed.
func listing(t *testing.T, dir string) string {
	t.Helper()
	var out []string
	err := filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(dir, p)
		switch {
		case rel == ".":
			return nil
		case d.IsDir():
			rel += "/"
		case d.Type()&os.ModeSymlink != 0:
			l, err := os.Readlink(p)
			if err != nil {
				return err
			}
			rel += " -> " + l
		default:
			rel += ": " + strings.TrimSpace(read(t, p))
		}
		out = append(out, conflictLabel.ReplaceAllString(rel, "(conflict)"))
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(out)
	return strings.Join(out, "\n")
}

// branchListing shows the branch in the same form.
func (r *rig) branchListing(t *testing.T) string {
	t.Helper()
	nodes, _, err := r.c.ListTree(context.Background(), "s", r.branch)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, n := range nodes {
		line := strings.TrimPrefix(n.Path, "/")
		switch n.Kind {
		case "dir":
			line += "/"
		case "symlink":
			line += " -> " + n.LinkTarget
		default:
			body, _ := r.remote(t, n.Path)
			line += ": " + strings.TrimSpace(body)
		}
		out = append(out, conflictLabel.ReplaceAllString(line, "(conflict)"))
	}
	sort.Strings(out)
	return strings.Join(out, "\n")
}

func want(t *testing.T, what, got string, lines ...string) {
	t.Helper()
	if w := sorted(lines); got != w {
		t.Errorf("%s:\n%s\n\nwant:\n%s", what, indent(got), indent(w))
	}
}

func sorted(lines []string) string {
	sort.Strings(lines)
	return strings.Join(lines, "\n")
}

func indent(s string) string { return "  " + strings.ReplaceAll(s, "\n", "\n  ") }

// The server replaces a link by a directory with files. The files must land in the directory, not where the link points,
// whatever it points at.
func TestLinkReplacedByDirectory(t *testing.T) {
	for _, at := range []string{"/docs", "/a/b/docs"} {
		for name, target := range map[string]string{
			"absolute": "OUTSIDE",
			"relative": "REL",
			"inside":   ".git/hooks",
			"dangling": "OUTSIDE/later",
		} {
			t.Run(strings.ReplaceAll(at[1:], "/", "_")+" "+name, func(t *testing.T) {
				eachMode(t, func(t *testing.T, restart bool) {
					r := newRig(t)
					outside := t.TempDir()
					write(t, filepath.Join(outside, "own.txt"), "mine\n")
					local := filepath.Join(r.dir, filepath.FromSlash(at))
					to := strings.ReplaceAll(target, "OUTSIDE", outside)
					switch target {
					case "REL":
						rel, err := filepath.Rel(filepath.Dir(local), outside)
						if err != nil {
							t.Fatal(err)
						}
						to = rel
					case ".git/hooks":
						to = filepath.ToSlash(strings.Repeat("../", strings.Count(at, "/")-1)) + to
						write(t, filepath.Join(r.dir, ".git", "hooks", "own"), "mine\n")
					}
					r.linkRemote(t, at, to)
					c := r.client(t, restart)
					if got, err := os.Readlink(local); err != nil || got != to {
						t.Fatalf("the link was not created: %q, %v", got, err)
					}
					r.removeRemote(t, at)
					r.putRemote(t, at+"/x.txt", "from the server\n")
					r.putRemote(t, at+"/sub/own.txt", "theirs\n")
					c.next(t)

					want(t, "outside", listing(t, outside), "own.txt: mine")
					if target == ".git/hooks" {
						want(t, ".git", listing(t, filepath.Join(r.dir, ".git")), "hooks/", "hooks/own: mine")
					}
					want(t, "local", listing(t, local), "x.txt: from the server", "sub/", "sub/own.txt: theirs")
					if got := conflictCopies(t, r.dir); len(got) != 0 {
						t.Errorf("conflict copies of an unchanged link: %v", got)
					}
					// The next cycles leave both sides alone.
					c.next(t)
					want(t, "local", listing(t, local), "x.txt: from the server", "sub/", "sub/own.txt: theirs")
					if got, _ := r.remote(t, at+"/x.txt"); got != "from the server\n" {
						t.Errorf("the server's x.txt = %q", got)
					}
				})
			})
		}
	}
}

// A release up to 0.11.8 kept the link and wrote the files through it, so its manifest has the link and paths below it.
// The files outside are left alone, and what the server has is not taken for deleted here.
func TestManifestWithPathsBelowALink(t *testing.T) {
	const body = "from the server\n"
	for _, c := range []struct {
		name string
		// The branch has the directory. Without it, it has the link again.
		directory bool
		// What the user did before starting the new release.
		repair func(t *testing.T, docs string)
	}{
		{"directory", true, func(t *testing.T, docs string) {}},
		{"link", false, func(t *testing.T, docs string) {}},
		{"link removed here", true, remove},
		{"link replaced here", true, func(t *testing.T, docs string) {
			remove(t, docs)
			if err := os.Mkdir(docs, 0o755); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newRig(t)
			outside := t.TempDir()
			write(t, filepath.Join(outside, "x.txt"), body)
			r.linkRemote(t, "/docs", outside)
			cl := r.client(t, true)
			cl.w.Close()
			etag := `"another"`
			if c.directory {
				r.removeRemote(t, "/docs")
				r.putRemote(t, "/docs/x.txt", body)
				n, err := r.c.HeadFile(context.Background(), "s", r.branch, "/docs/x.txt")
				if err != nil {
					t.Fatal(err)
				}
				etag = n.ETag
			}
			fi, err := os.Stat(filepath.Join(outside, "x.txt"))
			if err != nil {
				t.Fatal(err)
			}
			r.oldManifest(t, func(m map[string]map[string]any) {
				m["/docs/x.txt"] = map[string]any{"kind": "file", "size": fi.Size(), "mtime_ns": fi.ModTime().UnixNano(),
					"sha256": fmt.Sprintf("%x", sha256.Sum256([]byte(body))), "etag": etag, "mode": 0o644}
			})
			c.repair(t, filepath.Join(r.dir, "docs"))
			cl.next(t)
			cl.next(t)
			want(t, "outside", listing(t, outside), "x.txt: from the server")
			both := []string{"docs/", "docs/x.txt: from the server"}
			if !c.directory {
				both = []string{"docs -> " + outside}
			}
			want(t, "local", listing(t, r.dir), both...)
			want(t, "branch", r.branchListing(t), both...)
		})
	}
}

// The user learns where such files may be, because the next cycle can replace the link.
func TestOldWritesThroughALinkAreReported(t *testing.T) {
	r := newRig(t)
	link(t, "/elsewhere", filepath.Join(r.dir, "docs"))
	link(t, "a.txt", filepath.Join(r.dir, "plain"))
	c := r.client(t, true)
	c.w.Close()
	r.oldManifest(t, func(m map[string]map[string]any) {
		m["/docs/sub"] = map[string]any{"kind": "dir"}
		m["/docs/sub/x.txt"] = map[string]any{"kind": "file"}
	})
	log, err := os.Create(filepath.Join(t.TempDir(), "log"))
	if err != nil {
		t.Fatal(err)
	}
	stderr := os.Stderr
	os.Stderr = log
	syncer.New(c.w, r.dir, r.state)
	os.Stderr = stderr
	log.Close()
	got := read(t, log.Name())
	if strings.Count(got, "\n") != 1 || !strings.Contains(got, "/docs to /elsewhere;") {
		t.Errorf("log = %q", got)
	}
}

// The user's own link where the server has a directory: nothing is written through it, and it is not lost either.
func TestOwnLinkIsKeptAndNotFollowed(t *testing.T) {
	eachMode(t, func(t *testing.T, restart bool) {
		r := newRig(t)
		outside := t.TempDir()
		write(t, filepath.Join(outside, "own.txt"), "mine\n")
		c := r.client(t, restart)
		link(t, outside, filepath.Join(r.dir, "docs"))
		r.putRemote(t, "/docs/x.txt", "from the server\n")
		res := c.next(t)
		want(t, "outside", listing(t, outside), "own.txt: mine")
		after := []string{"docs/", "docs/x.txt: from the server", "docs (conflict) -> " + outside}
		want(t, "local", listing(t, r.dir), after...)
		want(t, "branch", r.branchListing(t), after...)
		if len(res.Conflicts) != 1 || res.Conflicts[0].Path != "/docs" {
			t.Errorf("conflicts = %+v", res.Conflicts)
		}
	})
}

// The user moves a synced directory elsewhere and links to it: its files are no longer part of the synced directory, so
// nothing the server does reaches them. The link stays, and what is new on the server is named.
func TestDirectoryMovedOutAndLinkedBack(t *testing.T) {
	for _, change := range []string{"none", "delete", "edit", "add"} {
		t.Run(change, func(t *testing.T) {
			eachMode(t, func(t *testing.T, restart bool) {
				r := newRig(t)
				outside := filepath.Join(t.TempDir(), "docs")
				write(t, filepath.Join(r.dir, "docs", "a.md"), "a\n")
				write(t, filepath.Join(r.dir, "docs", "b.md"), "b\n")
				c := r.client(t, restart)
				c.next(t)
				if err := os.Rename(filepath.Join(r.dir, "docs"), outside); err != nil {
					t.Fatal(err)
				}
				link(t, outside, filepath.Join(r.dir, "docs"))
				branch, named := []string{"docs -> " + outside}, ""
				switch change {
				case "delete":
					r.removeRemote(t, "/docs/a.md")
				case "edit":
					r.putRemote(t, "/docs/a.md", "a2\n")
					branch, named = []string{"docs/", "docs/a.md: a2"}, "/docs/a.md"
				case "add":
					r.putRemote(t, "/docs/c.md", "c\n")
					branch, named = []string{"docs/", "docs/c.md: c"}, "/docs/c.md"
				}
				var res workspace.DrainResult
				for range 3 {
					res = c.next(t)
				}
				want(t, "outside", listing(t, outside), "a.md: a", "b.md: b")
				want(t, "local", listing(t, r.dir), "docs -> "+outside)
				want(t, "branch", r.branchListing(t), branch...)
				if got := notSynced(res); (named == "") != (got == "") || !strings.Contains(got, named) {
					t.Errorf("not synced = %s, want %s", got, named)
				}
			})
		})
	}
}

// The same with a link to another folder of the synced one. os.Root follows such a link, so this is up to the check of the
// parents: nothing from the server lands in the folder the link leads to, and nothing in it is replaced or deleted.
func TestOwnLinkInsideTheDirectory(t *testing.T) {
	for _, target := range []string{".git/hooks", "private"} {
		t.Run(filepath.Base(target), func(t *testing.T) {
			eachMode(t, func(t *testing.T, restart bool) {
				r := newRig(t)
				r.putRemote(t, "/.mirabaseignore", "private/\n")
				docs, inside := filepath.Join(r.dir, "docs"), filepath.Join(r.dir, filepath.FromSlash(target))
				write(t, filepath.Join(docs, "a.md"), "a\n")
				write(t, filepath.Join(docs, "b.md"), "b\n")
				c := r.client(t, restart)
				c.next(t)
				// The files keep size and time, as an unchanged copy does.
				os.MkdirAll(filepath.Dir(inside), 0o755)
				if err := os.Rename(docs, inside); err != nil {
					t.Fatal(err)
				}
				write(t, filepath.Join(inside, "own"), "mine\n")
				link(t, target, docs)
				r.putRemote(t, "/docs/a.md", "a2\n")
				r.removeRemote(t, "/docs/b.md")
				r.putRemote(t, "/docs/post-commit", "theirs\n")
				r.putRemote(t, "/docs/sub/c.md", "theirs\n")
				var res workspace.DrainResult
				for range 2 {
					res = c.next(t)
				}
				want(t, "the link's target", listing(t, inside), "a.md: a", "b.md: b", "own: mine")
				if got, err := os.Readlink(docs); err != nil || got != target {
					t.Errorf("the link = %q, %v", got, err)
				}
				if got := notSynced(res); !strings.Contains(got, "/docs/post-commit") {
					t.Errorf("not synced = %s", got)
				}
				if got, _ := r.remote(t, "/docs/a.md"); got != "a2\n" {
					t.Errorf("the server's a.md = %q", got)
				}
			})
		})
	}
}

// Links that are not in the way of anything keep syncing in both directions.
func TestLinksSyncBothWays(t *testing.T) {
	eachMode(t, func(t *testing.T, restart bool) {
		r := newRig(t)
		write(t, filepath.Join(r.dir, "a.md"), "a\n")
		link(t, "a.md", filepath.Join(r.dir, "ours"))
		r.linkRemote(t, "/theirs", "/etc/hosts")
		c := r.client(t, restart)
		both := func(lines ...string) {
			t.Helper()
			want(t, "local", listing(t, r.dir), lines...)
			want(t, "branch", r.branchListing(t), lines...)
		}
		both("a.md: a", "ours -> a.md", "theirs -> /etc/hosts")

		// New targets on both sides.
		remove(t, filepath.Join(r.dir, "ours"))
		link(t, "missing.md", filepath.Join(r.dir, "ours"))
		r.removeRemote(t, "/theirs")
		r.linkRemote(t, "/theirs", "../elsewhere")
		c.next(t)
		both("a.md: a", "ours -> missing.md", "theirs -> ../elsewhere")

		// Deleted on both sides.
		remove(t, filepath.Join(r.dir, "ours"))
		r.removeRemote(t, "/theirs")
		c.next(t)
		both("a.md: a")
		if len(conflictCopies(t, r.dir)) != 0 {
			t.Error("a conflict copy was made")
		}
	})
}

// put makes p a file, a directory with a file, or a link on the server.
func (r *rig) putKind(t *testing.T, kind, p string) {
	t.Helper()
	switch kind {
	case "file":
		r.putRemote(t, p, "file\n")
	case "dir":
		r.putRemote(t, p+"/in.md", "in\n")
	case "symlink":
		r.linkRemote(t, p, "target")
	}
}

// shown is what putKind leaves, as listing shows it.
func shown(kind, name string) []string {
	return map[string][]string{
		"file":    {name + ": file"},
		"dir":     {name + "/", name + "/in.md: in"},
		"symlink": {name + " -> target"},
	}[kind]
}

var kinds = []string{"file", "dir", "symlink"}

// The server replaces a path by another kind of thing. An unchanged local side follows, without a conflict copy.
func TestServerReplacesKind(t *testing.T) {
	for _, from := range kinds {
		for _, to := range kinds {
			if from == to {
				continue
			}
			t.Run(from+" to "+to, func(t *testing.T) {
				eachMode(t, func(t *testing.T, restart bool) {
					r := newRig(t)
					r.putKind(t, from, "/x")
					c := r.client(t, restart)
					r.removeRemote(t, "/x")
					r.putKind(t, to, "/x")
					c.next(t)
					c.next(t)
					want(t, "local", listing(t, r.dir), shown(to, "x")...)
					want(t, "branch", r.branchListing(t), shown(to, "x")...)
				})
			})
		}
	}
}

// The same with a local change that was not uploaded yet: it is kept. A file or a link becomes a conflict copy and is
// uploaded; a directory stays and is named.
func TestServerReplacesKindOfChangedPath(t *testing.T) {
	for _, from := range kinds {
		for _, to := range kinds {
			if from == to {
				continue
			}
			t.Run(from+" to "+to, func(t *testing.T) {
				eachMode(t, func(t *testing.T, restart bool) {
					r := newRig(t)
					r.putKind(t, from, "/x")
					c := r.client(t, restart)
					kept := r.changeKind(t, from, to)
					r.removeRemote(t, "/x")
					r.putKind(t, to, "/x")
					res := c.next(t)
					c.next(t)
					kept(res)
				})
			})
		}
	}
}

// changeKind changes x here, which is of the kind from, before the server puts one of the kind to in its place. The
// function it returns checks that both are kept.
func (r *rig) changeKind(t *testing.T, from, to string) (kept func(workspace.DrainResult)) {
	t.Helper()
	x := filepath.Join(r.dir, "x")
	local, branch, conflicts, named := shown(to, "x"), shown(to, "x"), 1, ""
	switch from {
	case "file":
		write(t, x, "my edit\n")
		local = append(local, "x (conflict): my edit")
		branch = append(branch, "x (conflict): my edit")
	case "symlink":
		remove(t, x)
		link(t, "my-target", x)
		local = append(local, "x (conflict) -> my-target")
		branch = append(branch, "x (conflict) -> my-target")
	case "dir":
		write(t, filepath.Join(x, "draft.md"), "my draft\n")
		write(t, filepath.Join(x, ".env"), "SECRET=1\n")
		local = []string{"x/", "x/draft.md: my draft", "x/.env: SECRET=1"}
		conflicts, named = 0, "/x"
	}
	return func(res workspace.DrainResult) {
		t.Helper()
		want(t, "local", listing(t, r.dir), local...)
		want(t, "branch", r.branchListing(t), branch...)
		if len(res.Conflicts) != conflicts || conflicts == 1 && res.Conflicts[0].Path != "/x" {
			t.Errorf("conflicts = %+v", res.Conflicts)
		}
		if got := notSynced(res); got != named {
			t.Errorf("not synced = %s, want %s", got, named)
		}
	}
}

func arrives(t *testing.T, what string, c <-chan struct{}) {
	t.Helper()
	select {
	case <-c:
	case <-time.After(15 * time.Second):
		t.Fatal("did not come: " + what)
	}
}

// The same when the server's answer that the path is gone arrives after a listing that has the new one. "file to file"
// is an ordinary edit of a file that a program on the other side saves by deleting it and writing it again.
func TestLateAnswerThatAChangedPathIsGone(t *testing.T) {
	for _, from := range []string{"file", "symlink"} { // The feed names the files of a folder, not the folder.
		for _, to := range kinds {
			t.Run(from+" to "+to, func(t *testing.T) {
				r, b := newBetween(t)
				if from == to {
					r.putRemote(t, "/x", "before\n")
					if from == "symlink" {
						r.removeRemote(t, "/x")
						r.linkRemote(t, "/x", "before")
					}
				} else {
					r.putKind(t, from, "/x")
				}
				w, s := r.open(t)
				defer w.Close()
				var held, refreshed atomic.Bool
				var once sync.Once
				applied, cycled := make(chan struct{}), make(chan struct{})
				onChange := w.OnRemoteChange
				w.OnRemoteChange = func(p string) {
					onChange(p)
					if !held.Load() {
						return
					}
					late := refreshed.Load()
					once.Do(func() { close(applied) })
					if late {
						<-cycled // Otherwise the feed could repair the tree before the cycle reads it.
					}
				}
				ctx := context.Background()
				if err := w.Start(ctx); err != nil {
					t.Fatal(err)
				}
				if err := s.Cycle(ctx); err != nil {
					t.Fatal(err)
				}
				r.drain(t, w)
				kept := r.changeKind(t, from, to)

				asked, answer := make(chan struct{}), make(chan struct{})
				b.run(func(rw http.ResponseWriter, req *http.Request) bool {
					if !strings.HasSuffix(req.URL.Path, "/tree") || req.URL.Query().Get("path") != "/x" || !held.CompareAndSwap(false, true) {
						return false
					}
					rec := httptest.NewRecorder()
					b.h.ServeHTTP(rec, req)
					close(asked)
					<-answer
					maps.Copy(rw.Header(), rec.Header())
					rw.WriteHeader(rec.Code)
					rw.Write(rec.Body.Bytes())
					return true
				})
				r.removeRemote(t, "/x")
				arrives(t, "the question about the path", asked)
				r.putKind(t, to, "/x")
				listed := make(chan error, 1)
				go func() {
					err := w.RefreshTree(ctx)
					refreshed.Store(true)
					listed <- err
				}()
				// The listing waits for the answer. One that does not is in the tree long before the time is up, and the
				// answer then comes last. The time cannot make this fail when the listing does wait.
				var err error
				select {
				case err = <-listed:
					close(answer)
				case <-time.After(300 * time.Millisecond):
					close(answer)
					err = <-listed
				}
				if err != nil {
					t.Fatal(err)
				}
				arrives(t, "the late answer", applied)
				err = s.Cycle(ctx)
				close(cycled)
				if err != nil {
					t.Fatal(err)
				}
				res := r.drain(t, w)
				(&client{r: r, w: w, s: s}).next(t)
				kept(res)
			})
		}
	}
}

// The user replaces a path by another kind of thing: the branch follows.
func TestUserReplacesKind(t *testing.T) {
	for _, from := range kinds {
		for _, to := range kinds {
			if from == to {
				continue
			}
			t.Run(from+" to "+to, func(t *testing.T) {
				eachMode(t, func(t *testing.T, restart bool) {
					r := newRig(t)
					r.putKind(t, from, "/x")
					c := r.client(t, restart)
					x := filepath.Join(r.dir, "x")
					remove(t, x)
					switch to {
					case "file":
						write(t, x, "file\n")
					case "dir":
						write(t, filepath.Join(x, "in.md"), "in\n")
					case "symlink":
						link(t, "target", x)
					}
					c.next(t)
					c.next(t)
					want(t, "local", listing(t, r.dir), shown(to, "x")...)
					want(t, "branch", r.branchListing(t), shown(to, "x")...)
				})
			})
		}
	}
}

// An ignored directory stays where it is when the server puts a file or a link at its path, and the rest still syncs.
func TestIgnoredDirectoryInTheWay(t *testing.T) {
	for _, kind := range []string{"file", "symlink"} {
		t.Run(kind, func(t *testing.T) {
			eachMode(t, func(t *testing.T, restart bool) {
				r := newRig(t)
				write(t, filepath.Join(r.dir, "node_modules", "dep", "index.js"), "code\n")
				write(t, filepath.Join(r.dir, "a.md"), "a\n")
				r.putKind(t, kind, "/node_modules")
				r.putRemote(t, "/b.md", "b\n")
				c := r.client(t, restart)
				c.next(t)
				want(t, "local", listing(t, r.dir), "node_modules/", "node_modules/dep/", "node_modules/dep/index.js: code", "a.md: a", "b.md: b")
				want(t, "branch", r.branchListing(t), append(shown(kind, "node_modules"), "a.md: a", "b.md: b")...)
			})
		})
	}
}

// MEMORY.md is never written, and no mode is changed, through a link.
func TestMemoryIsNotWrittenThroughALink(t *testing.T) {
	for _, at := range []string{".mirabase", ".mirabase/memory", ".mirabase/memory/MEMORY.md"} {
		t.Run(filepath.Base(at), func(t *testing.T) {
			r := newRig(t)
			outside := t.TempDir()
			target := outside
			if filepath.Base(at) == "MEMORY.md" {
				target = filepath.Join(outside, "own.txt")
			}
			own := filepath.Join(outside, "own.txt")
			write(t, own, "mine\n")
			if err := os.Chmod(own, 0o600); err != nil {
				t.Fatal(err)
			}
			link(t, target, filepath.Join(r.dir, filepath.FromSlash(at)))
			c := r.client(t, false)
			c.s.WriteMemory(context.Background())
			want(t, "outside", listing(t, outside), "own.txt: mine")
			if fi, err := os.Stat(own); err != nil || fi.Mode().Perm() != 0o600 {
				t.Errorf("mode of the target = %v, %v", fi.Mode(), err)
			}
		})
	}
}

// listed adds nodes to every tree listing, as only a server that does not check its paths would.
type listed struct {
	h     http.Handler
	nodes []map[string]any
}

func (l *listed) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet || !strings.HasSuffix(r.URL.Path, "/tree") {
		l.h.ServeHTTP(w, r)
		return
	}
	rec := httptest.NewRecorder()
	l.h.ServeHTTP(rec, r)
	var body map[string]any
	dec := json.NewDecoder(bytes.NewReader(rec.Body.Bytes()))
	dec.UseNumber()
	if rec.Code != http.StatusOK || dec.Decode(&body) != nil {
		w.WriteHeader(rec.Code)
		io.Copy(w, rec.Body)
		return
	}
	data, _ := body["data"].([]any)
	for _, n := range l.nodes {
		data = append(data, n)
	}
	body["data"] = data
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(body)
}

// Paths that no server should list are left out: they do not reach the disk, and the rest still syncs.
func TestPathsThatLeaveTheDirectory(t *testing.T) {
	parent := t.TempDir()
	h := &listed{h: fakeserver.New(fakeserver.Options{Key: "k"})}
	for _, p := range []string{"/../evil", "/a/../../evil2", "/a/..", "/.MIRABASE/memory", "/.mirabase/conflicts", "//evil3"} {
		h.nodes = append(h.nodes, map[string]any{"path": p, "name": filepath.Base(p), "kind": "symlink", "link_target": "/etc/hosts"})
	}
	r := newRigOn(t, h)
	r.dir = filepath.Join(parent, "dir")
	write(t, filepath.Join(r.dir, "a.md"), "a\n")
	r.putRemote(t, "/b.md", "b\n")
	c := r.client(t, false)
	c.next(t)
	want(t, "local", listing(t, parent), "dir/", "dir/a.md: a", "dir/b.md: b")
}

// A link above the synced directory, or to it, is the user's own way to it, and what the server has is written there. The
// scan does not enter a synced directory that is a link itself, so nothing is uploaded from one.
func TestDirectoryReachedThroughALink(t *testing.T) {
	for _, to := range []string{"real", "real/ws"} {
		t.Run(filepath.Base(to), func(t *testing.T) {
			eachMode(t, func(t *testing.T, restart bool) {
				r := newRig(t)
				top := t.TempDir()
				ws := filepath.Join(top, "real", "ws")
				write(t, filepath.Join(ws, "docs", "a.md"), "a\n")
				link(t, filepath.FromSlash(to), filepath.Join(top, "way"))
				if r.dir = filepath.Join(top, "way"); to == "real" {
					r.dir = filepath.Join(r.dir, "ws")
				}
				r.putRemote(t, "/docs/b.md", "b\n")
				c := r.client(t, restart)
				write(t, filepath.Join(ws, "docs", "a.md"), "a2\n")
				r.putRemote(t, "/docs/b.md", "b2\n")
				r.putRemote(t, "/new/c.md", "c\n")
				c.next(t)
				c.next(t)
				both := []string{"docs/", "docs/a.md: a2", "docs/b.md: b2", "new/", "new/c.md: c"}
				want(t, "directory", listing(t, ws), both...)
				if to == "real" {
					want(t, "branch", r.branchListing(t), both...)
				}
			})
		})
	}
}
