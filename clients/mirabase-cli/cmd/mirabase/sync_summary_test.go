package main

import (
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

func TestSyncSummaryWithNothingNew(t *testing.T) {
	m := &workspace.Meta{Dir: "/notes", Space: "ext:o'neil", Branch: "br_1"}
	got := syncSummary(syncer.Stats{Unchanged: set("/a"), Rejected: set("/bad")}, workspace.DrainResult{}, m)
	if len(got) != 2 || !strings.Contains(got[0], "0 uploaded, 1 unchanged (skipped), 0 deleted, 0 downloaded, 1 not synced") ||
		got[1] != "  the branch br_1 has no new changes from /notes" {
		t.Fatalf("got %q", got)
	}
	if q := shellQuote("ext:o'neil"); q != `'ext:o'\''neil'` {
		t.Fatalf("shellQuote = %s", q)
	}
	if q := shellQuote(""); q != "''" {
		t.Fatalf("shellQuote empty = %s", q)
	}
}
