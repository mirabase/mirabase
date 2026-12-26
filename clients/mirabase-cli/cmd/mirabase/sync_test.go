package main

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
)

// printed runs f and returns what it wrote to *to, os.Stdout or os.Stderr.
func printed(t *testing.T, to **os.File, f func()) string {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	old := *to
	*to = w
	done := make(chan string)
	go func() {
		b, _ := io.ReadAll(r)
		done <- string(b)
	}()
	f()
	*to = old
	w.Close()
	return <-done
}

func stdout(t *testing.T, f func()) string {
	t.Helper()
	return printed(t, &os.Stdout, f)
}

func syncOnce(t *testing.T, dir string, args ...string) (int, string) {
	t.Helper()
	var code int
	out := stdout(t, func() {
		var err error
		if code, err = cmdSync(context.Background(), append([]string{dir, "--space", "s", "--once"}, args...)); err != nil {
			t.Fatal(err)
		}
	})
	return code, out
}

// shortState puts the state where the path of the control socket is not too long for macOS.
func shortState(t *testing.T) {
	t.Helper()
	d, err := os.MkdirTemp("/tmp", "mbs")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(d) })
	t.Setenv("MIRABASE_STATE_DIR", d)
}

func put(t *testing.T, p, body string) {
	t.Helper()
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// sync --once names every path it could not sync, with the reason, and exits with 1; so does a later drain, in a new
// process. The next run ends with 0 once nothing is left.
func TestSyncNamesWhatItCouldNotSync(t *testing.T) {
	fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	put(t, filepath.Join(dir, "big.bin"), "\x00big")
	put(t, filepath.Join(dir, "plan(1).md"), "half")
	put(t, filepath.Join(dir, "plan（1）.md"), "full")
	put(t, filepath.Join(dir, "bad\\name.md"), "x")
	fault := func(body string) {
		resp, err := http.Post(os.Getenv("MIRABASE_API_URL")+"/__fake/fault", "application/json", bytes.NewReader([]byte(body)))
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
	}
	fault(`{"status":413,"code":"payload_too_large","match":"PUT /v2/spaces/s/files","count":-1}`)
	want := []string{
		"  failed put /big.bin: 413 payload_too_large",
		"  not synced /plan（1）.md: the server treats this name and /plan(1).md as the same; rename one of them",
		`  not synced /bad\name.md: the server does not accept this name`,
	}
	for range 2 {
		code, out := syncOnce(t, dir)
		if code != exitFailed || !strings.Contains(out, "2 not synced (see above), ") || !strings.Contains(out, " failed\n") {
			t.Fatalf("exit %d:\n%s", code, out)
		}
		for _, l := range want {
			if !strings.Contains(out, l) {
				t.Fatalf("missing %q in\n%s", l, out)
			}
		}
	}
	var code int
	out := stdout(t, func() { code, _ = cmdDrain(context.Background(), []string{dir}) })
	if code != exitFailed || !strings.Contains(out, want[0]) || !strings.Contains(out, want[1]) {
		t.Fatalf("drain exit %d:\n%s", code, out)
	}
	fault(`{"count":0}`)
	os.Rename(filepath.Join(dir, "plan（1）.md"), filepath.Join(dir, "plan 1.md"))
	os.Remove(filepath.Join(dir, "bad\\name.md"))
	if code, out := syncOnce(t, dir); code != exitOK || !strings.Contains(out, "everything uploaded") {
		t.Fatalf("exit %d:\n%s", code, out)
	}
}

// Moving a directory to a new branch after the old one was abandoned keeps the text only the old branch had.
func TestSyncToANewBranchAfterTheOldOneIsGone(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	ctx := context.Background()
	branch := func(name string) string {
		b, err := c.CreateBranch(ctx, "s", api.CreateBranchRequest{Name: name}, "")
		if err != nil {
			t.Fatal(err)
		}
		return b.ID
	}
	first := branch("one")
	syncOnce(t, dir, "--branch", first)
	put(t, filepath.Join(dir, "readme.md"), "edited on branch one")
	put(t, filepath.Join(dir, "added.md"), "added on branch one")
	if code, out := syncOnce(t, dir, "--branch", first); code != exitOK {
		t.Fatalf("exit %d:\n%s", code, out)
	}
	if err := c.AbandonBranch(ctx, "s", first); err != nil {
		t.Fatal(err)
	}
	if code, out := syncOnce(t, dir, "--branch", branch("two")); code != exitOverwritten {
		t.Fatalf("exit %d:\n%s", code, out)
	}
	texts := map[string]bool{}
	ents, _ := os.ReadDir(dir)
	for _, e := range ents {
		b, _ := os.ReadFile(filepath.Join(dir, e.Name()))
		texts[string(b)] = true
	}
	for _, want := range []string{"top", "edited on branch one", "added on branch one"} {
		if !texts[want] {
			t.Errorf("%q is gone; the directory holds %v", want, texts)
		}
	}
}

// A merged branch is not found by its name, and after some days not by its id either. What was synced with it is on the
// server all the same: a file changed since is a plain edit, not a conflict, and a file deleted since is deleted.
func TestSyncToANewBranchAfterAMergedOneIsNotFound(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	ctx := context.Background()
	branch := func(name string) string {
		b, err := c.CreateBranch(ctx, "s", api.CreateBranchRequest{Name: name}, "")
		if err != nil {
			t.Fatal(err)
		}
		return b.ID
	}
	first := branch("one")
	syncOnce(t, dir, "--branch", "one")
	put(t, filepath.Join(dir, "added.md"), "first text")
	put(t, filepath.Join(dir, "gone.md"), "to be deleted")
	if code, out := syncOnce(t, dir, "--branch", "one"); code != exitOK {
		t.Fatalf("exit %d:\n%s", code, out)
	}
	if _, err := c.Merge(ctx, "s", first, api.MergeRequest{Message: "m", OnConflict: "abort"}, "merge"); err != nil {
		t.Fatal(err)
	}
	put(t, filepath.Join(dir, "added.md"), "second text")
	put(t, filepath.Join(dir, "readme.md"), "edited")
	if err := os.Remove(filepath.Join(dir, "gone.md")); err != nil {
		t.Fatal(err)
	}
	second := branch("two")
	code, out := syncOnce(t, dir, "--branch", "two")
	if code != exitOK || !strings.Contains(out, "2 uploaded") || !strings.Contains(out, "1 deleted, 0 downloaded") {
		t.Fatalf("exit %d:\n%s", code, out)
	}
	if _, err := c.StatTree(ctx, "s", second, "/gone.md"); api.StatusOf(err) != http.StatusNotFound {
		t.Fatalf("gone.md on branch two: %v", err)
	}
	if left, _ := filepath.Glob(filepath.Join(dir, "*conflict*")); len(left) > 0 {
		t.Fatalf("conflict copies: %v", left)
	}
}

// The server gives the name of an abandoned branch to the next one. A sync to it by that name keeps the files only the
// old branch had, also when the state directory was written by a version that did not keep the branch's id.
func TestSyncToANewBranchWithTheNameOfALostOne(t *testing.T) {
	for name, old := range map[string]bool{"id kept": false, "written by an older version": true} {
		t.Run(name, func(t *testing.T) {
			c := fakeSpace(t)
			shortState(t)
			dir := t.TempDir()
			ctx := context.Background()
			branch := func() string {
				b, err := c.CreateBranch(ctx, "s", api.CreateBranchRequest{Name: "import"}, "")
				if err != nil {
					t.Fatal(err)
				}
				return b.ID
			}
			first := branch()
			put(t, filepath.Join(dir, "n1.md"), "one")
			put(t, filepath.Join(dir, "n2.md"), "two")
			if code, out := syncOnce(t, dir, "--branch", "import"); code != exitOK {
				t.Fatalf("exit %d:\n%s", code, out)
			}
			if old {
				metas, _ := filepath.Glob(filepath.Join(os.Getenv("MIRABASE_STATE_DIR"), "*", "meta.json"))
				if len(metas) != 1 {
					t.Fatalf("meta files: %v", metas)
				}
				b, _ := os.ReadFile(metas[0])
				put(t, metas[0], strings.Replace(string(b), "branch_id", "unknown", 1))
			}
			if err := c.AbandonBranch(ctx, "s", first); err != nil {
				t.Fatal(err)
			}
			second := branch()
			var code int
			var out string
			said := printed(t, &os.Stderr, func() { code, out = syncOnce(t, dir, "--branch", "import") })
			if code != exitOK || !strings.Contains(out, "2 uploaded") {
				t.Fatalf("exit %d:\n%s%s", code, out, said)
			}
			if !strings.Contains(said, "uploaded again: /n1.md, /n2.md") {
				t.Fatalf("the log does not name the files:\n%s", said)
			}
			for _, n := range []string{"n1.md", "n2.md"} {
				if _, err := os.Stat(filepath.Join(dir, n)); err != nil {
					t.Error(err)
				}
				if _, err := c.StatTree(ctx, "s", second, "/"+n); err != nil {
					t.Errorf("%s on the new branch: %v", n, err)
				}
			}
		})
	}
}

// What changed in the Space after the branch was merged comes to the directory, although the branch was given by its
// name and is no longer found by it: no conflict copy, and nothing deleted there comes back.
func TestSyncAfterAMergeTakesWhatChangedInTheSpace(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	ctx := context.Background()
	branch := func(name string) string {
		b, err := c.CreateBranch(ctx, "s", api.CreateBranchRequest{Name: name}, "")
		if err != nil {
			t.Fatal(err)
		}
		return b.ID
	}
	merge := func(id string) {
		if _, err := c.Merge(ctx, "s", id, api.MergeRequest{Message: "m", OnConflict: "abort"}, "merge-"+id); err != nil {
			t.Fatal(err)
		}
	}
	first := branch("one")
	put(t, filepath.Join(dir, "n1.md"), "one")
	put(t, filepath.Join(dir, "n2.md"), "two")
	if code, out := syncOnce(t, dir, "--branch", "one"); code != exitOK {
		t.Fatalf("exit %d:\n%s", code, out)
	}
	merge(first)
	there := branch("there")
	if _, err := c.PutFile(ctx, "s", there, "/n1.md", strings.NewReader("one, changed"), 12, api.PutOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := c.TreeOps(ctx, "s", there, []api.TreeOp{{Op: "delete", Path: "/n2.md"}}, "del"); err != nil {
		t.Fatal(err)
	}
	merge(there)
	branch("two")
	code, out := syncOnce(t, dir, "--branch", "two")
	if code != exitOK || !strings.Contains(out, "0 uploaded") {
		t.Fatalf("exit %d:\n%s", code, out)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "n1.md")); string(b) != "one, changed" {
		t.Errorf("n1.md = %q", b)
	}
	if _, err := os.Stat(filepath.Join(dir, "n2.md")); err == nil {
		t.Error("n2.md is still here")
	}
	if left, _ := filepath.Glob(filepath.Join(dir, "*conflict*")); len(left) > 0 {
		t.Errorf("conflict copies: %v", left)
	}
}

// Switching a directory to another branch shows that branch's files. What was uploaded to the first one, also in its
// last run, is not taken for a local change and does not go up to the second.
func TestSyncToAnotherBranchTakesItsFiles(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	// The command in the warning has to work for a path like this one.
	dir := filepath.Join(t.TempDir(), "my vault")
	ctx := context.Background()
	var ids []string
	for _, name := range []string{"one", "two"} {
		b, err := c.CreateBranch(ctx, "s", api.CreateBranchRequest{Name: name}, "")
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, b.ID)
	}
	syncOnce(t, dir, "--branch", ids[0])
	put(t, filepath.Join(dir, "readme.md"), "edited on branch one")
	put(t, filepath.Join(dir, "added.md"), "added on branch one")
	for i, want := range []string{"edited on branch one", "top", "edited on branch one"} {
		var code int
		var out string
		warned := printed(t, &os.Stderr, func() { code, out = syncOnce(t, dir, "--branch", ids[i%2]) })
		if code != exitOK {
			t.Fatalf("run %d: exit %d:\n%s", i, code, out)
		}
		if back := "/my vault' --space s --branch " + ids[(i+1)%2] + "`"; strings.Contains(warned, back) != (i > 0) {
			t.Fatalf("run %d: %q in the log is %v:\n%s", i, back, i == 0, warned)
		}
		if b, err := os.ReadFile(filepath.Join(dir, "readme.md")); string(b) != want {
			t.Fatalf("run %d: readme.md = %q, %v; want %q\n%s", i, b, err, want, out)
		}
		if _, err := os.Stat(filepath.Join(dir, "added.md")); (err == nil) != (i != 1) {
			t.Fatalf("run %d: added.md: %v", i, err)
		}
	}
	if _, err := c.StatTree(ctx, "s", ids[1], "/added.md"); api.StatusOf(err) != http.StatusNotFound {
		t.Fatalf("added.md on branch two: %v", err)
	}
}

// Starting sync for a directory that is no longer there, as with a disk that is not mounted, downloads the branch again
// and deletes nothing on it.
func TestSyncIntoADirectoryThatIsGone(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	dir := filepath.Join(t.TempDir(), "notes")
	b, err := c.CreateBranch(context.Background(), "s", api.CreateBranchRequest{Name: "one"}, "")
	if err != nil {
		t.Fatal(err)
	}
	syncOnce(t, dir, "--branch", b.ID)
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	code, out := syncOnce(t, dir, "--branch", b.ID)
	if code != exitOK || !strings.Contains(out, " 0 deleted, 4 downloaded") {
		t.Fatalf("exit %d:\n%s", code, out)
	}
	if got, err := os.ReadFile(filepath.Join(dir, "readme.md")); string(got) != "top" {
		t.Fatalf("readme.md = %q, %v", got, err)
	}
	if _, err := c.StatTree(context.Background(), "s", b.ID, "/readme.md"); err != nil {
		t.Fatalf("readme.md on the branch: %v", err)
	}
}

// Without --branch, a directory goes on with the branch it was last used with, and never with another one that got its
// name. When that branch takes no more writes, sync says what became of it and changes nothing.
func TestSyncWithoutBranchDoesNotTakeANamesake(t *testing.T) {
	for name, tc := range map[string]struct {
		end  func(ctx context.Context, c *api.Client, id string) error
		old  bool
		want string
	}{
		"merged": {want: "is merged", end: func(ctx context.Context, c *api.Client, id string) error {
			_, err := c.Merge(ctx, "s", id, api.MergeRequest{Message: "m", OnConflict: "abort"}, "merge")
			return err
		}},
		"abandoned": {want: "is abandoned", end: func(ctx context.Context, c *api.Client, id string) error {
			return c.AbandonBranch(ctx, "s", id)
		}},
		"written by an older version": {old: true, want: "its name belongs to another branch now",
			end: func(ctx context.Context, c *api.Client, id string) error { return c.AbandonBranch(ctx, "s", id) }},
	} {
		t.Run(name, func(t *testing.T) {
			c := fakeSpace(t)
			shortState(t)
			dir := t.TempDir()
			ctx := context.Background()
			work := func() string {
				b, err := c.CreateBranch(ctx, "s", api.CreateBranchRequest{Name: "work"}, "")
				if err != nil {
					t.Fatal(err)
				}
				return b.ID
			}
			first := work()
			put(t, filepath.Join(dir, "a.md"), "one")
			syncOnce(t, dir, "--branch", "work")
			put(t, filepath.Join(dir, "a.md"), "two")
			if code, out := syncOnce(t, dir); code != exitOK || !strings.Contains(out, "1 uploaded") {
				t.Fatalf("while the branch is active: exit %d:\n%s", code, out)
			}
			if tc.old {
				metas, _ := filepath.Glob(filepath.Join(os.Getenv("MIRABASE_STATE_DIR"), "*", "meta.json"))
				b, _ := os.ReadFile(metas[0])
				put(t, metas[0], strings.NewReplacer("branch_id", "unknown", `"branch": "`+first, `"branch": "work`).Replace(string(b)))
			}
			if err := tc.end(ctx, c, first); err != nil {
				t.Fatal(err)
			}
			other := work()
			if _, err := c.PutFile(ctx, "s", other, "/other.md", strings.NewReader("a draft"), 7, api.PutOptions{}); err != nil {
				t.Fatal(err)
			}
			put(t, filepath.Join(dir, "a.md"), "three")
			code, err := cmdSync(ctx, []string{dir, "--space", "s", "--once"})
			if code != exitFailed || err == nil || !strings.Contains(err.Error(), tc.want) || !strings.Contains(err.Error(), "--branch") {
				t.Fatalf("exit %d: %v", code, err)
			}
			if _, err := os.Stat(filepath.Join(dir, "other.md")); err == nil {
				t.Error("the other branch's file came into the directory")
			}
			if d, err := c.Diff(ctx, "s", other, ""); err != nil || len(d) != 1 {
				t.Errorf("the other branch has %v, %v; want only /other.md", d, err)
			}
		})
	}
}

// The state of an older version has only the branch's name, which the server does not find once the branch is merged. The
// message must not say that the branch is gone from the server.
func TestSyncWithoutBranchWhenOnlyTheNameIsKnown(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	ctx := context.Background()
	b, err := c.CreateBranch(ctx, "s", api.CreateBranchRequest{Name: "work"}, "")
	if err != nil {
		t.Fatal(err)
	}
	put(t, filepath.Join(dir, "a.md"), "one")
	syncOnce(t, dir, "--branch", "work")
	metas, _ := filepath.Glob(filepath.Join(os.Getenv("MIRABASE_STATE_DIR"), "*", "meta.json"))
	meta, _ := os.ReadFile(metas[0])
	put(t, metas[0], strings.Replace(string(meta), "branch_id", "unknown", 1))
	if _, err := c.Merge(ctx, "s", b.ID, api.MergeRequest{Message: "m", OnConflict: "abort"}, "merge"); err != nil {
		t.Fatal(err)
	}
	code, err := cmdSync(ctx, []string{dir, "--space", "s", "--once"})
	if want := "the branch work, which this directory was last used with, is merged, abandoned or no longer on the server"; code != exitFailed || err == nil || !strings.Contains(err.Error(), want) {
		t.Fatalf("exit %d: %v", code, err)
	}
}

// Writes that wait for a branch that takes none any more do not stop the next sync: the files are in the directory, and
// go to the new branch.
func TestSyncToANewBranchWithWritesForALostOne(t *testing.T) {
	for _, end := range []string{"abandoned", "merged"} {
		t.Run(end, func(t *testing.T) {
			c := fakeSpace(t)
			shortState(t)
			dir := t.TempDir()
			ctx := context.Background()
			branch := func(name string) string {
				b, err := c.CreateBranch(ctx, "s", api.CreateBranchRequest{Name: name}, "")
				if err != nil {
					t.Fatal(err)
				}
				return b.ID
			}
			fault := func(body string) {
				resp, err := http.Post(os.Getenv("MIRABASE_API_URL")+"/__fake/fault", "application/json", strings.NewReader(body))
				if err != nil {
					t.Fatal(err)
				}
				resp.Body.Close()
			}
			first := branch("one")
			put(t, filepath.Join(dir, "a.md"), "one")
			syncOnce(t, dir, "--branch", first)
			// The run ends in the middle of its uploads.
			put(t, filepath.Join(dir, "a.md"), "one, edited")
			put(t, filepath.Join(dir, "b.md"), "two")
			fault(`{"status":503,"code":"unavailable","match":"PUT /v2/spaces/s/files|POST /v2/spaces/s","count":-1}`)
			short, cancel := context.WithTimeout(ctx, 2*time.Second)
			stdout(t, func() { cmdSync(short, []string{dir, "--space", "s", "--branch", first, "--once"}) })
			cancel()
			fault(`{"count":0}`)
			states, _ := filepath.Glob(filepath.Join(os.Getenv("MIRABASE_STATE_DIR"), "*"))
			if n, err := workspaceHasPending(states[0]); err != nil || n == 0 {
				t.Fatalf("%d writes wait, %v; the test needs some", n, err)
			}
			second := branch("two")
			if _, err := cmdSync(ctx, []string{dir, "--space", "s", "--branch", second, "--once"}); err == nil || !strings.Contains(err.Error(), "run drain first") {
				t.Fatalf("while the first branch is active: %v", err)
			}
			var err error
			if end == "merged" {
				_, err = c.Merge(ctx, "s", first, api.MergeRequest{Message: "m", OnConflict: "abort"}, "merge")
			} else {
				err = c.AbandonBranch(ctx, "s", first)
			}
			if err != nil {
				t.Fatal(err)
			}
			if code, out := syncOnce(t, dir, "--branch", second); code != exitOK {
				t.Fatalf("exit %d:\n%s", code, out)
			}
			for p, want := range map[string]string{"a.md": "one, edited", "b.md": "two"} {
				if b, err := os.ReadFile(filepath.Join(dir, p)); string(b) != want {
					t.Errorf("%s here = %q, %v", p, b, err)
				}
				n, err := c.StatTree(ctx, "s", second, "/"+p)
				if err != nil || n.Size == nil || *n.Size != int64(len(want)) {
					t.Errorf("%s on the new branch: %+v, %v", p, n, err)
				}
			}
			if left, _ := filepath.Glob(filepath.Join(dir, "*conflict*")); len(left) > 0 {
				t.Errorf("conflict copies: %v", left)
			}
		})
	}
}

// A directory given by a symbolic link is synced like the one the link leads to.
func TestSyncOfADirectoryGivenByALink(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	root := t.TempDir()
	dir, link := filepath.Join(root, "real"), filepath.Join(root, "link")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(dir, link); err != nil {
		t.Fatal(err)
	}
	b, err := c.CreateBranch(context.Background(), "s", api.CreateBranchRequest{Name: "one"}, "")
	if err != nil {
		t.Fatal(err)
	}
	put(t, filepath.Join(dir, "n1.md"), "one")
	if code, out := syncOnce(t, link, "--branch", b.ID); code != exitOK || !strings.Contains(out, "1 uploaded") {
		t.Fatalf("exit %d:\n%s", code, out)
	}
	if _, err := c.StatTree(context.Background(), "s", b.ID, "/n1.md"); err != nil {
		t.Fatal(err)
	}
	// The next run finds the state of this one.
	if err := os.Remove(filepath.Join(dir, "n1.md")); err != nil {
		t.Fatal(err)
	}
	if code, out := syncOnce(t, link); code != exitOK || !strings.Contains(out, "1 deleted, 0 downloaded") {
		t.Fatalf("exit %d:\n%s", code, out)
	}
}
