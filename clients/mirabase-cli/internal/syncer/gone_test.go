package syncer

import (
	"slices"
	"testing"
)

// A folder can be away when the scan reads the directory, back while the scan looks at the files that it did not find,
// and away again when the scan looks at the folder. Deleting the folder in the Space would delete the files that were
// seen in it, and the next pull would then delete them here.
func TestFolderIsNotDeletedAroundAFileThatIsHere(t *testing.T) {
	gone := []string{"/other/x.md", "/other", "/docs/sub/c.md", "/docs/sub/b.md", "/docs/sub", "/docs/a.md", "/docs", "/a/b/x.md", "/a/b", "/a"}
	looked := map[string]int{}
	got := notHere(gone, slices.Values([]string{"/a/b/unread.md"}), func(p string) bool {
		looked[p]++
		return p == "/docs/sub/c.md"
	})
	if want := []string{"/other/x.md", "/other", "/docs/sub/b.md", "/docs/a.md", "/a/b/x.md"}; !slices.Equal(got, want) {
		t.Errorf("deleted %q, want %q", got, want)
	}
	for p, n := range looked {
		if n > 1 {
			t.Errorf("looked at %s %d times", p, n)
		}
	}
}
