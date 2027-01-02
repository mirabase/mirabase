package main

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
)

// syncMerge runs sync --once --merge and returns what it printed and its error.
func syncMerge(t *testing.T, dir string, args ...string) (int, string, error) {
	t.Helper()
	var code int
	var err error
	out := stdout(t, func() {
		code, err = cmdSync(context.Background(), append([]string{dir, "--space", "s", "--once", "--merge", "--message", "nightly"}, args...))
	})
	return exitCode(err, code), out, err
}

// onMain returns the content of a file of the main line, and "" when it is not there.
func onMain(t *testing.T, p string) string {
	t.Helper()
	out := t.TempDir()
	if code, err := cmdPull(context.Background(), []string{out, "--space", "s"}); err != nil || code != 0 {
		t.Fatalf("pull: exit %d: %v", code, err)
	}
	b, _ := os.ReadFile(filepath.Join(out, p))
	return string(b)
}

func branches(t *testing.T, c *api.Client) map[string]int {
	t.Helper()
	l, err := c.ListBranches(context.Background(), "s")
	if err != nil {
		t.Fatal(err)
	}
	n := map[string]int{}
	for _, b := range l {
		n[b.State]++
	}
	return n
}

// The same command, run again and again as a scheduled job does, brings each change and each deletion to the main line.
func TestSyncMergeRunAgain(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	put(t, filepath.Join(dir, "a.md"), "one")
	put(t, filepath.Join(dir, "b.md"), "stays")
	code, out, err := syncMerge(t, dir)
	if code != exitOK || !strings.Contains(out, "merged into the main line: 2 written, 0 deleted") || strings.Contains(out, "mirabase branch merge") {
		t.Fatalf("exit %d, %v:\n%s", code, err, out)
	}
	if got := onMain(t, "a.md"); got != "one" {
		t.Fatalf("a.md on main = %q", got)
	}
	put(t, filepath.Join(dir, "a.md"), "two")
	if code, out, err = syncMerge(t, dir); code != exitOK || onMain(t, "a.md") != "two" {
		t.Fatalf("second run: exit %d, %v:\n%s", code, err, out)
	}
	if code, out, err = syncMerge(t, dir); code != exitOK || !strings.Contains(out, "nothing to merge") {
		t.Fatalf("run without a change: exit %d, %v:\n%s", code, err, out)
	}
	if err := os.Remove(filepath.Join(dir, "a.md")); err != nil {
		t.Fatal(err)
	}
	code, out, err = syncMerge(t, dir)
	if code != exitOK || !strings.Contains(out, "0 written, 1 deleted") || onMain(t, "a.md") != "" || onMain(t, "b.md") != "stays" {
		t.Fatalf("deletion: exit %d, %v:\n%s", code, err, out)
	}
	if n := branches(t, c); n["active"] != 0 {
		t.Fatalf("branches left open: %v", n)
	}
}

// A refused file keeps the whole branch from the main line; once it is fixed, the next run merges all of it.
func TestSyncMergeStopsWhenAFileIsRefused(t *testing.T) {
	fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	put(t, filepath.Join(dir, "good.md"), "good")
	put(t, filepath.Join(dir, "bad\\name.md"), "x")
	code, out, err := syncMerge(t, dir)
	if code != exitFailed || err != nil || !strings.Contains(out, "not merged: ") || !strings.Contains(out, "mirabase branch merge ") {
		t.Fatalf("exit %d, %v:\n%s", code, err, out)
	}
	if got := onMain(t, "good.md"); got != "" {
		t.Fatalf("good.md on main = %q", got)
	}
	if err := os.Remove(filepath.Join(dir, "bad\\name.md")); err != nil {
		t.Fatal(err)
	}
	// Nothing is uploaded in this run: the branch has the file already.
	if code, out, err = syncMerge(t, dir); code != exitOK || onMain(t, "good.md") != "good" {
		t.Fatalf("exit %d, %v:\n%s", code, err, out)
	}
}

// When main changed the same file, nothing is merged and both versions stay.
func TestSyncMergeStopsOnAConflictWithMain(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	if code, out := syncOnce(t, dir); code != exitOK {
		t.Fatalf("exit %d:\n%s", code, out)
	}
	put(t, filepath.Join(dir, "readme.md"), "from here")
	put(t, filepath.Join(dir, "new.md"), "new")
	if code, out := syncOnce(t, dir); code != exitOK {
		t.Fatalf("exit %d:\n%s", code, out)
	}
	if _, err := c.PutFile(context.Background(), "s", "", "/readme.md", strings.NewReader("from there"), 10, api.PutOptions{Idem: "there"}); err != nil {
		t.Fatal(err)
	}
	code, out, err := syncMerge(t, dir)
	if code != exitFailed || api.CodeOf(err) != "merge_conflict" || !strings.Contains(out, "/readme.md") || !strings.Contains(out, "--on-conflict") {
		t.Fatalf("exit %d, %v:\n%s", code, err, out)
	}
	if onMain(t, "readme.md") != "from there" || onMain(t, "new.md") != "" {
		t.Fatal("main changed")
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "readme.md")); string(b) != "from here" {
		t.Fatalf("readme.md here = %q", b)
	}
}

// The first run into an empty directory of an empty Space has nothing to merge and is no failure.
func TestSyncMergeOfNothingAtAll(t *testing.T) {
	fakeSpace(t)
	shortState(t)
	var code int
	var err error
	out := stdout(t, func() {
		code, err = cmdSync(context.Background(), []string{t.TempDir(), "--space", "empty", "--once", "--merge", "--message", "m"})
	})
	if code != exitOK || err != nil || !strings.Contains(out, "nothing to merge") {
		t.Fatalf("exit %d, %v:\n%s", code, err, out)
	}
}

// A merge leaves symbolic links out. They stay in the directory in the runs after it.
func TestSyncMergeKeepsLinks(t *testing.T) {
	fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	put(t, filepath.Join(dir, "a.md"), "one")
	if err := os.Symlink("a.md", filepath.Join(dir, "link.md")); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		code, out, err := syncMerge(t, dir)
		if code != exitOK {
			t.Fatalf("exit %d, %v:\n%s", code, err, out)
		}
		if to, err := os.Readlink(filepath.Join(dir, "link.md")); err != nil || to != "a.md" {
			t.Fatalf("the link is gone: %q, %v\n%s", to, err, out)
		}
	}
}

// A branch that somebody merged is followed by a new one; one that somebody abandoned is not, since its changes were
// turned down.
func TestSyncMergeAfterTheBranchWasClosed(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	ctx := context.Background()
	open := func() string {
		l, err := c.ListBranches(ctx, "s")
		if err != nil {
			t.Fatal(err)
		}
		for _, b := range l {
			if b.State == "active" {
				return b.ID
			}
		}
		t.Fatal("no open branch")
		return ""
	}
	dir := t.TempDir()
	put(t, filepath.Join(dir, "a.md"), "one")
	syncOnce(t, dir)
	if _, err := c.Merge(ctx, "s", open(), api.MergeRequest{Message: "by hand"}, "hand"); err != nil {
		t.Fatal(err)
	}
	put(t, filepath.Join(dir, "a.md"), "two")
	if code, out, err := syncMerge(t, dir); code != exitOK || onMain(t, "a.md") != "two" {
		t.Fatalf("exit %d, %v:\n%s", code, err, out)
	}

	dir = t.TempDir()
	put(t, filepath.Join(dir, "refused.md"), "x")
	syncOnce(t, dir)
	if err := c.AbandonBranch(ctx, "s", open()); err != nil {
		t.Fatal(err)
	}
	code, _, err := syncMerge(t, dir)
	if code != exitFailed || err == nil || !strings.Contains(err.Error(), "is abandoned") || onMain(t, "refused.md") != "" {
		t.Fatalf("exit %d, %v", code, err)
	}
}

// The server removes a merged branch after some days. A run after that goes on, because the directory knows its own merge.
func TestSyncMergeAfterTheMergedBranchIsRemoved(t *testing.T) {
	fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	put(t, filepath.Join(dir, "a.md"), "one")
	if code, out, err := syncMerge(t, dir); code != exitOK {
		t.Fatalf("exit %d, %v:\n%s", code, err, out)
	}
	resp, err := http.Post(os.Getenv("MIRABASE_API_URL")+"/__fake/fault", "application/json",
		strings.NewReader(`{"status":404,"code":"branch_not_found","match":"GET /v2/spaces/s/branches/br","count":1}`))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	put(t, filepath.Join(dir, "a.md"), "two")
	if code, out, err := syncMerge(t, dir); code != exitOK || onMain(t, "a.md") != "two" {
		t.Fatalf("exit %d, %v:\n%s", code, err, out)
	}
}

// A command line that cannot run is refused before a key is needed.
func TestSyncMergeFlags(t *testing.T) {
	t.Setenv("MIRABASE_API_KEY", "")
	for _, args := range [][]string{
		{"--merge", "--message", "m"},
		{"--once", "--merge"},
		{"--once", "--message", "m"},
		{"--once", "--merge", "--message", "  "},
		{"--once", "--merge", "--message", "a\tb"},
		{"--once", "--merge", "--message", "a\u2028b"},
		{"--once", "--max-delete", "3"},
		{"--once", "--merge", "--message", "two\nlines"},
		{"--once", "--merge", "--message", strings.Repeat("字", 121)},
	} {
		code, err := cmdSync(context.Background(), append([]string{t.TempDir(), "--space", "s"}, args...))
		var usage usageError
		if exitCode(err, code) != 2 || !errors.As(err, &usage) {
			t.Errorf("%v: exit %d, %v", args, code, err)
		}
	}
}
