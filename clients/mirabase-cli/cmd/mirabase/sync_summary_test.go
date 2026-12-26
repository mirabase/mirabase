package main

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/syncer"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
)

func set(paths ...string) map[string]bool {
	out := map[string]bool{}
	for _, p := range paths {
		out[p] = true
	}
	return out
}

func TestSyncSummaryCountsAndMergeCommand(t *testing.T) {
	m := &workspace.Meta{Dir: "/srv/My Notes", Space: "default", Branch: "br_123"}
	st := syncer.Stats{Uploaded: set("/a", "/b", "/c"), Unchanged: set("/d"), Deleted: set("/e"), Downloaded: set("/f", "/g")}
	res := workspace.DrainResult{Failed: []journal.Failure{{Op: journal.Op{Kind: journal.OpPut, Path: "/c"}, Reason: "x"}}}
	got := strings.Join(syncSummary(st, res, m), "\n")
	want := "  summary: 2 uploaded, 1 unchanged (skipped), 1 deleted, 2 downloaded, 1 failed\n" +
		"  the changes are on branch br_123; the main line changes when you merge it:\n" +
		"    mirabase branch merge br_123 --message 'Sync My Notes' --space default"
	if got != want {
		t.Fatalf("got\n%s\nwant\n%s", got, want)
	}
}

// A write that still waits when the run is blocked has not reached the branch.
func TestSyncSummaryLeavesOutWhatWaits(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	dir := t.TempDir()
	put(t, filepath.Join(dir, "old.md"), "old")
	syncOnce(t, dir)
	put(t, filepath.Join(dir, "a.md"), "a")
	put(t, filepath.Join(dir, "b.md"), "b")
	os.Remove(filepath.Join(dir, "old.md"))
	fault := func(count string) {
		resp, err := http.Post(os.Getenv("MIRABASE_API_URL")+"/__fake/fault", "application/json", strings.NewReader(
			`{"status":401,"code":"unauthorized","match":"PUT /v2/spaces|POST /v2/spaces/s/files/batch|POST /v2/spaces/s/tree|DELETE /v2/spaces","count":`+count+`}`))
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
	}
	fault("-1")
	code, out := syncOnce(t, dir)
	if code != exitFailed || !strings.Contains(out, "3 writes not yet uploaded") || !strings.Contains(out, "summary: 0 uploaded, 4 unchanged (skipped), 0 deleted,") ||
		!strings.Contains(out, "has no new changes") {
		t.Errorf("exit %d:\n%s", code, out)
	}
	fault("0")
	if code, out := syncOnce(t, dir); code != exitOK {
		t.Errorf("exit %d:\n%s", code, out)
	}
	branches, err := filepath.Glob(filepath.Join(os.Getenv("MIRABASE_STATE_DIR"), "*", "meta.json"))
	if err != nil || len(branches) != 1 {
		t.Fatal(branches, err)
	}
	m, err := workspace.LoadMeta(filepath.Dir(branches[0]))
	if err != nil {
		t.Fatal(err)
	}
	if !inSpace(t, c, m.Branch, "/a.md") || inSpace(t, c, m.Branch, "/old.md") {
		t.Error("the writes did not arrive")
	}
}

func TestSyncSummaryNamesWhatTheRulesLeaveOut(t *testing.T) {
	m := &workspace.Meta{Dir: "/notes", Space: "default", Branch: "br_1"}
	got := syncSummary(syncer.Stats{LeftOut: map[string]bool{"/日记/": true, "/Journal/": false}}, workspace.DrainResult{}, m)
	if len(got) != 4 || got[1] != "  left out by .mirabaseignore: /Journal/, /日记/" ||
		got[2] != "  still on the server from before, and no longer synced: /日记/" {
		t.Fatalf("got %q", got)
	}
	if got := leftOut(map[string]bool{}); len(got) != 1 || got[0] != "  left out by .mirabaseignore: nothing" {
		t.Fatalf("no match: %q", got)
	}
	many := map[string]bool{}
	for i := range maxLeftOut + 2 {
		many[fmt.Sprintf("/%02d", i)] = false
	}
	if got := leftOut(many); len(got) != 1 || !strings.HasSuffix(got[0], ", /19 and 2 more") {
		t.Fatalf("many: %q", got)
	}
}

func TestSyncSummaryWithNothingNew(t *testing.T) {
	m := &workspace.Meta{Dir: "/notes", Space: "ext:o'neil", Branch: "br_1"}
	got := syncSummary(syncer.Stats{Unchanged: set("/a"), Rejected: set("/bad")}, workspace.DrainResult{}, m)
	if len(got) != 2 || !strings.Contains(got[0], "0 uploaded, 1 unchanged (skipped), 0 deleted, 0 downloaded, 1 not synced") ||
		got[1] != "  the branch br_1 has no new changes from /notes" {
		t.Fatalf("got %q", got)
	}
}
