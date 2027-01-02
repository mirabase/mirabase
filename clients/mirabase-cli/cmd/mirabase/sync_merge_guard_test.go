package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
)

func putMain(t *testing.T, c *api.Client, p, body string) {
	t.Helper()
	if _, err := c.PutFile(context.Background(), "s", "", p, strings.NewReader(body), int64(len(body)), api.PutOptions{Idem: randKey("t")}); err != nil {
		t.Fatal(err)
	}
}

func fault(t *testing.T, body string) {
	t.Helper()
	resp, err := http.Post(os.Getenv("MIRABASE_API_URL")+"/__fake/fault", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
}

// onlyState returns the state of the only directory the test has synced.
func onlyState(t *testing.T) (*workspace.Meta, string) {
	t.Helper()
	states, err := workspace.ListStates(os.Getenv("MIRABASE_STATE_DIR"))
	if err != nil || len(states) != 1 {
		t.Fatalf("%v, %v", states, err)
	}
	m, err := workspace.LoadMeta(states[0])
	if err != nil {
		t.Fatal(err)
	}
	return m, states[0]
}

func mustMerge(t *testing.T, dir string) string {
	t.Helper()
	code, out, err := syncMerge(t, dir)
	if code != exitOK || err != nil {
		t.Fatalf("exit %d, %v:\n%s", code, err, out)
	}
	return out
}

// A disk that is not connected leaves an empty directory. The run stops before it changes anything, whatever else happens
// meanwhile, and goes on when the disk is back.
func TestSyncMergeOfAMissingDisk(t *testing.T) {
	for name, stir := range map[string]func(*testing.T, *api.Client, string){
		"nothing else":         func(*testing.T, *api.Client, string) {},
		"a new file on main":   func(t *testing.T, c *api.Client, _ string) { putMain(t, c, "/colleague.md", "new") },
		"a new file here":      func(t *testing.T, _ *api.Client, dir string) { put(t, filepath.Join(dir, "cron.log"), "started") },
		"a file that main has": func(t *testing.T, _ *api.Client, dir string) { put(t, filepath.Join(dir, "readme.md"), "started") },
	} {
		t.Run(name, func(t *testing.T) {
			c := fakeSpace(t)
			shortState(t)
			dir := filepath.Join(t.TempDir(), "disk")
			mustMerge(t, dir)
			away := dir + ".away"
			if err := errors.Join(os.Rename(dir, away), os.Mkdir(dir, 0o755)); err != nil {
				t.Fatal(err)
			}
			stir(t, c, dir)
			for run := range 3 {
				code, out, err := syncMerge(t, dir)
				if code != exitFailed || err == nil || !strings.Contains(err.Error(), "of the 4 files synced before are no longer in") || onMain(t, "notes/plan.md") != "the plan" {
					t.Fatalf("run %d: exit %d, %v:\n%s", run, code, err, out)
				}
			}
			if err := errors.Join(os.RemoveAll(dir), os.Rename(away, dir)); err != nil {
				t.Fatal(err)
			}
			mustMerge(t, dir)
			if onMain(t, "readme.md") != "top" || name == "a new file on main" && onMain(t, "colleague.md") != "new" {
				t.Fatal("main lost a file")
			}
		})
	}
}

// A run without --merge may have put the deletions on the branch already.
func TestSyncMergeOfDeletionsLeftOnTheBranch(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	syncOnce(t, dir)
	for _, p := range []string{"readme.md", "notes", "other"} {
		if err := os.RemoveAll(filepath.Join(dir, p)); err != nil {
			t.Fatal(err)
		}
	}
	putMain(t, c, "/colleague.md", "new")
	syncOnce(t, dir)
	for range 2 {
		code, out, err := syncMerge(t, dir)
		if code != exitFailed || err != nil || !strings.Contains(out, "it would delete 4 files from main and leave 1") || onMain(t, "readme.md") != "top" {
			t.Fatalf("exit %d, %v:\n%s", code, err, out)
		}
	}
	if code, out, err := syncMerge(t, dir, "--max-delete", "4"); code != exitOK || onMain(t, "readme.md") != "" || onMain(t, "colleague.md") != "new" {
		t.Fatalf("exit %d, %v:\n%s", code, err, out)
	}
}

// Up to half of the files may go without a word; more needs --max-delete, which is also a stricter limit.
func TestSyncMergeMaxDelete(t *testing.T) {
	fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	mustMerge(t, dir)
	if err := os.RemoveAll(filepath.Join(dir, "notes")); err != nil {
		t.Fatal(err)
	}
	if code, _, err := syncMerge(t, dir, "--max-delete", "1"); code != exitFailed || err == nil || !strings.Contains(err.Error(), "--max-delete 2") {
		t.Fatalf("exit %d, %v", code, err)
	}
	if out := mustMerge(t, dir); !strings.Contains(out, "0 written, 2 deleted") {
		t.Fatal(out)
	}
	if err := errors.Join(os.RemoveAll(filepath.Join(dir, "other")), os.Rename(filepath.Join(dir, "readme.md"), filepath.Join(dir, "start.md"))); err != nil {
		t.Fatal(err)
	}
	if code, out, err := syncMerge(t, dir, "--max-delete", "2"); code != exitOK || onMain(t, "start.md") != "top" || onMain(t, "other/x.md") != "" {
		t.Fatalf("exit %d, %v:\n%s", code, err, out)
	}
}

func TestDiffNotToMerge(t *testing.T) {
	deleted := func(n int, base string) []api.DiffEntry {
		return slices.Repeat([]api.DiffEntry{{Path: "/gone", Change: "deleted", Kind: "file", BaseVersionID: base}}, n)
	}
	added := api.DiffEntry{Path: "/a", Change: "added", Kind: "file"}
	link := api.DiffEntry{Path: "/link", Change: "added", Kind: "symlink"}
	for name, x := range map[string]struct {
		diff  []api.DiffEntry
		here  map[string]bool
		max   int
		stops bool
	}{
		"half":                            {deleted(3, "ver"), set("/a", "/b", "/c"), noMaxDelete, false},
		"more than half":                  {deleted(4, "ver"), set("/a", "/b", "/c"), noMaxDelete, true},
		"a new file does not count":       {append(deleted(3, "ver"), added), set("/a", "/b", "/c"), noMaxDelete, true},
		"an old link takes nothing away":  {append(deleted(1, "ver"), link), set("/a"), noMaxDelete, false},
		"allowed":                         {deleted(4, "ver"), nil, 4, false},
		"one more than allowed":           {deleted(5, "ver"), set("/a", "/b", "/c", "/d", "/e", "/f"), 4, true},
		"files only the branch had":       {deleted(5, ""), set("/a"), noMaxDelete, false},
		"empty folders":                   {[]api.DiffEntry{{Change: "deleted", Kind: "dir"}}, nil, noMaxDelete, false},
		"a link that took a file's place": {[]api.DiffEntry{{Change: "modified", Kind: "symlink"}}, set("/a"), noMaxDelete, true},
		"a link that is new":              {[]api.DiffEntry{link}, set("/link"), noMaxDelete, false},
	} {
		if why := diffNotToMerge(x.diff, x.here, x.max); (why != "") != x.stops {
			t.Errorf("%s: %q", name, why)
		}
	}
}

// A directory below a mount point is not there at all while the disk is missing. Making it and downloading the Space into
// it would make the files on the disk look edited later, and undo what others changed on main.
func TestSyncMergeOfADirectoryThatIsNotThere(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	dir := filepath.Join(t.TempDir(), "notes")
	mustMerge(t, dir)
	away := dir + ".away"
	if err := os.Rename(dir, away); err != nil {
		t.Fatal(err)
	}
	putMain(t, c, "/readme.md", "edited there")
	putMain(t, c, "/added.md", "added there")
	for range 2 {
		code, out, err := syncMerge(t, dir, "--max-delete", "100")
		if code != exitFailed || err == nil || !strings.Contains(err.Error(), "does not exist, and 4 files") {
			t.Fatalf("exit %d, %v:\n%s", code, err, out)
		}
		if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("the directory was made: %v", err)
		}
	}
	if err := os.Rename(away, dir); err != nil {
		t.Fatal(err)
	}
	mustMerge(t, dir)
	if onMain(t, "readme.md") != "edited there" || onMain(t, "added.md") != "added there" {
		t.Fatal("main lost what others changed")
	}
	// As the message says: without --merge the files are downloaded again, and later runs merge.
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if code, _, _ := syncMerge(t, dir); code != exitFailed {
		t.Fatalf("exit %d", code)
	}
	if code, out := syncOnce(t, dir); code != exitOK || !strings.Contains(out, "0 deleted, 5 downloaded") {
		t.Fatalf("exit %d:\n%s", code, out)
	}
	mustMerge(t, dir)
	if onMain(t, "readme.md") != "edited there" {
		t.Fatal("main lost a file")
	}
}

// Writes that wait for a branch that somebody merged do not stop the run, and no branch is left behind.
func TestSyncMergeWithWritesForAMergedBranch(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	put(t, filepath.Join(dir, "a.md"), "A")
	syncOnce(t, dir)
	m, sd := onlyState(t)
	w, err := workspace.Open(workspace.Config{API: c, Meta: m, StateDir: sd})
	if err != nil {
		t.Fatal(err)
	}
	w.PutDir("/queued")
	w.Close()
	if _, err := c.Merge(context.Background(), "s", m.BranchID, api.MergeRequest{Message: "by hand"}, "hand"); err != nil {
		t.Fatal(err)
	}
	mustMerge(t, dir)
	if n := branches(t, c)["active"]; n != 0 {
		t.Fatalf("%d branches left open", n)
	}
}

// What somebody deletes or edits on main after a merge is taken over here, also when the server has removed the merged
// branch by the time of the next run. It is not uploaded again.
func TestSyncMergeTakesChangesOfMainAfterTheBranchIsRemoved(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	put(t, filepath.Join(dir, "secret.md"), "remove me")
	put(t, filepath.Join(dir, "a.md"), "v1")
	mustMerge(t, dir)
	if err := c.TreeOps(context.Background(), "s", "", []api.TreeOp{{Op: "delete", Path: "/secret.md"}}, "del"); err != nil {
		t.Fatal(err)
	}
	putMain(t, c, "/a.md", "v2")
	fault(t, `{"status":404,"code":"branch_not_found","match":"GET /v2/spaces/s/branches/br","count":1}`)
	mustMerge(t, dir)
	if onMain(t, "secret.md") != "" || onMain(t, "a.md") != "v2" {
		t.Fatal("main changed")
	}
	if _, err := os.Stat(filepath.Join(dir, "secret.md")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("secret.md is still here: %v", err)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "a.md")); string(b) != "v2" {
		t.Fatalf("a.md = %q", b)
	}
}

// The branch the run synced is merged, not another one that has its old name now.
func TestSyncMergeDoesNotTakeANamesake(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	ctx := context.Background()
	dir := t.TempDir()
	b, err := c.CreateBranch(ctx, "s", api.CreateBranchRequest{Name: "draft"}, "one")
	if err != nil {
		t.Fatal(err)
	}
	put(t, filepath.Join(dir, "mine.md"), "mine")
	syncOnce(t, dir, "--branch", "draft")
	if _, err := c.PatchBranch(ctx, "s", b.ID, api.PatchBranchRequest{Name: "draft-old"}); err != nil {
		t.Fatal(err)
	}
	other, err := c.CreateBranch(ctx, "s", api.CreateBranchRequest{Name: "draft"}, "two")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.PutFile(ctx, "s", other.ID, "/unreviewed.md", strings.NewReader("x"), 1, api.PutOptions{Idem: "u"}); err != nil {
		t.Fatal(err)
	}
	mustMerge(t, dir)
	if onMain(t, "unreviewed.md") != "" || onMain(t, "mine.md") != "mine" {
		t.Fatal("the wrong branch was merged")
	}
	mustMerge(t, dir)
	if _, err := os.Stat(filepath.Join(dir, "mine.md")); err != nil {
		t.Fatal(err)
	}
}

// A conflict copy stops the merge until somebody has looked at it, and the output says how to go on.
func TestSyncMergeAfterAConflictCopy(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	put(t, filepath.Join(dir, "a.md"), "v1")
	mustMerge(t, dir)
	put(t, filepath.Join(dir, "a.md"), "here")
	putMain(t, c, "/a.md", "there")
	for range 2 {
		code, out, err := syncMerge(t, dir)
		if code != exitOverwritten || err != nil || !strings.Contains(out, "mirabase drain "+dir+" --ack") {
			t.Fatalf("exit %d, %v:\n%s", code, err, out)
		}
	}
	stdout(t, func() {
		if _, err := cmdDrain(context.Background(), []string{dir, "--ack"}); err != nil {
			t.Fatal(err)
		}
	})
	put(t, filepath.Join(dir, "later.md"), "later")
	mustMerge(t, dir)
	if onMain(t, "a.md") != "there" || onMain(t, "later.md") != "later" {
		t.Fatal("not merged after --ack")
	}
}

// A merge would leave the link out and keep the file it replaced, so somebody has to decide.
func TestSyncMergeStopsWhenALinkReplacesAFile(t *testing.T) {
	fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	put(t, filepath.Join(dir, "a.md"), "A")
	put(t, filepath.Join(dir, "b.md"), "B")
	mustMerge(t, dir)
	link := filepath.Join(dir, "b.md")
	if err := errors.Join(os.Remove(link), os.Symlink("a.md", link)); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		code, out, err := syncMerge(t, dir)
		if code != exitFailed || err != nil || !strings.Contains(out, "/b.md is a symbolic link here") {
			t.Fatalf("exit %d, %v:\n%s", code, err, out)
		}
		if to, err := os.Readlink(link); err != nil || to != "a.md" {
			t.Fatalf("the link is gone: %q, %v", to, err)
		}
	}
}

// While another process has the directory open, the run changes neither its state nor the Space.
func TestSyncMergeBesideAnotherProcess(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	put(t, filepath.Join(dir, "a.md"), "A")
	syncOnce(t, dir)
	m, sd := onlyState(t)
	w, err := workspace.Open(workspace.Config{API: c, Meta: m, StateDir: sd})
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	if _, err := c.Merge(context.Background(), "s", m.BranchID, api.MergeRequest{Message: "by hand"}, "hand"); err != nil {
		t.Fatal(err)
	}
	code, _, err := syncMerge(t, dir)
	if code != exitFailed || !errors.Is(err, workspace.ErrBusy) {
		t.Fatalf("exit %d, %v", code, err)
	}
	if after, _ := onlyState(t); after.BranchID != m.BranchID || branches(t, c)["active"] != 0 {
		t.Fatalf("branch %s became %s", m.BranchID, after.BranchID)
	}
}

// A merge whose answer is lost is not reported as not done, and the next run goes on.
func TestSyncMergeWithoutAnAnswer(t *testing.T) {
	fakeSpace(t)
	shortState(t)
	direct := os.Getenv("MIRABASE_API_URL")
	u, err := url.Parse(direct)
	if err != nil {
		t.Fatal(err)
	}
	proxy := httputil.NewSingleHostReverseProxy(u)
	lose := true
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if lose && strings.HasSuffix(r.URL.Path, "/merge") {
			proxy.ServeHTTP(httptest.NewRecorder(), r)
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		proxy.ServeHTTP(w, r)
	}))
	defer srv.Close()
	t.Setenv("MIRABASE_API_URL", srv.URL)
	dir := t.TempDir()
	put(t, filepath.Join(dir, "a.md"), "one")
	code, out, err := syncMerge(t, dir)
	if code != exitFailed || err == nil || !strings.Contains(err.Error(), "did not confirm") {
		t.Fatalf("exit %d, %v:\n%s", code, err, out)
	}
	lose = false
	put(t, filepath.Join(dir, "a.md"), "two")
	mustMerge(t, dir)
	if got := onMain(t, "a.md"); got != "two" {
		t.Fatalf("a.md on main = %q", got)
	}
}

// Every refusal of the server comes with the command that merges the branch later.
func TestSyncMergeRefusedByTheServer(t *testing.T) {
	fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	put(t, filepath.Join(dir, "a.md"), "one")
	for reply, want := range map[string]string{
		`"status":409,"code":"merge_too_large"`: "--paths /folder",
		`"status":403,"code":"forbidden"`:       "to merge it later",
	} {
		fault(t, `{`+reply+`,"match":"POST /v2/spaces/s/branches/","count":-1}`)
		// The first run opens its branch with a POST too.
		if m, err := workspace.ListStates(os.Getenv("MIRABASE_STATE_DIR")); err != nil || len(m) == 0 {
			fault(t, `{"count":0}`)
			syncOnce(t, dir)
			fault(t, `{`+reply+`,"match":"POST /v2/spaces/s/branches/","count":-1}`)
		}
		code, out, err := syncMerge(t, dir)
		if code != exitFailed || err == nil || !strings.Contains(out, want) || !strings.Contains(out, "mirabase branch merge br_") {
			t.Fatalf("%s: exit %d, %v:\n%s", reply, code, err, out)
		}
	}
	fault(t, `{"count":0}`)
	mustMerge(t, dir)
}

func TestMergeSummary(t *testing.T) {
	got := mergeSummary(&api.MergeResult{
		MergedItems:  []api.MergedPath{{Op: "create"}, {Op: "update"}, {Op: "delete"}, {Op: "mkdir"}},
		SkippedItems: []api.MergeSkipped{{Reason: "symlink"}, {Reason: "unchanged"}},
	})
	if want := "  merged into the main line: 2 written, 1 deleted, 1 folders made, 1 symbolic links left out"; got != want {
		t.Fatalf("got %q", got)
	}
}
