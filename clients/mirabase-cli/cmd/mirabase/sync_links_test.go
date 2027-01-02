package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
)

// A merge leaves symbolic links out. A sync to a new branch after it does not take that for a deletion.
func TestSyncToANewBranchAfterAMergeKeepsLinks(t *testing.T) {
	c := fakeSpace(t)
	shortState(t)
	ctx := context.Background()
	dir := t.TempDir()
	if err := os.Symlink("readme.md", filepath.Join(dir, "link.md")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"one", "two"} {
		b, err := c.CreateBranch(ctx, "s", api.CreateBranchRequest{Name: name}, "")
		if err != nil {
			t.Fatal(err)
		}
		if code, out := syncOnce(t, dir, "--branch", name); code != exitOK {
			t.Fatalf("exit %d:\n%s", code, out)
		}
		if to, err := os.Readlink(filepath.Join(dir, "link.md")); err != nil || to != "readme.md" {
			t.Fatalf("branch %s: the link is gone: %q, %v", name, to, err)
		}
		if _, err := c.Merge(ctx, "s", b.ID, api.MergeRequest{Message: "m"}, "merge-"+name); err != nil {
			t.Fatal(err)
		}
	}
}
