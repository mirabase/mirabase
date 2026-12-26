package syncer_test

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/text/unicode/norm"
)

// composed hides which form of "é" a name has: file systems differ in whether a rename to the other form changes it.
var composed = norm.NFC.String

// oneFile reports whether the file system of the synced directory takes both names for the same file.
func oneFile(t *testing.T, a, b string) bool {
	t.Helper()
	dir := t.TempDir()
	write(t, filepath.Join(dir, filepath.FromSlash(a)), "")
	_, err := os.Lstat(filepath.Join(dir, filepath.FromSlash(b)))
	return err == nil
}

// lower makes two listings comparable whose names differ in case.
func lower(listing string) string { return sorted(strings.Split(strings.ToLower(listing), "\n")) }

// The server compares names without regard to case and to how "é" is encoded.
var spellings = []struct{ name, old, new string }{
	{"directory", "Docs/a.md", "docs/a.md"},
	{"file", "docs/readme.md", "docs/README.md"},
	{"letter in two characters", "docs/\u00e9.md", "docs/e\u0301.md"},
}

// Renaming a file or a directory to another spelling of its name loses nothing, here or on the server. The branch keeps
// the name it has, also where the two spellings are two files here.
func TestRenameToAnotherSpelling(t *testing.T) {
	for _, tc := range spellings {
		t.Run(tc.name, func(t *testing.T) {
			eachMode(t, func(t *testing.T, restart bool) {
				r := newRig(t)
				write(t, filepath.Join(r.dir, filepath.FromSlash(tc.old)), "text\n")
				c := r.client(t, restart)
				from, to := tc.old, tc.new
				if path.Dir(from) != path.Dir(to) {
					from, to = path.Dir(from), path.Dir(to)
				}
				if err := os.Rename(filepath.Join(r.dir, from), filepath.Join(r.dir, to)); err != nil {
					t.Fatal(err)
				}
				there := tc.old
				both := func(text string) {
					t.Helper()
					want(t, "directory", composed(listing(t, r.dir)), path.Dir(tc.new)+"/", composed(tc.new)+": "+text)
					want(t, "branch", r.branchListing(t), path.Dir(there)+"/", there+": "+text)
				}
				for range 3 {
					c.next(t)
				}
				both("text")
				write(t, filepath.Join(r.dir, filepath.FromSlash(tc.new)), "edited here\n")
				c.next(t)
				c.next(t)
				both("edited here")
				r.putRemote(t, "/"+there, "edited there\n")
				c.next(t)
				c.next(t)
				both("edited there")
			})
		})
	}
}

// After such a rename, a manifest of 0.11.8 or older has the path in both spellings.
func TestManifestWithBothSpellings(t *testing.T) {
	if !oneFile(t, "docs", "Docs") {
		t.Skip("two directories here")
	}
	r := newRig(t)
	write(t, filepath.Join(r.dir, "Docs", "a.md"), "text\n")
	c := r.client(t, true)
	c.w.Close()
	if err := os.Rename(filepath.Join(r.dir, "Docs"), filepath.Join(r.dir, "docs")); err != nil {
		t.Fatal(err)
	}
	r.oldManifest(t, func(m map[string]map[string]any) { m["/docs"], m["/docs/a.md"] = m["/Docs"], m["/Docs/a.md"] })
	for range 3 {
		c.next(t)
		want(t, "directory", listing(t, r.dir), "docs/", "docs/a.md: text")
		want(t, "branch", r.branchListing(t), "Docs/", "Docs/a.md: text")
	}
}

// Nor is anything lost when another client changed the spelling, also of a file with a change that is not uploaded yet.
// Each side keeps its own spelling.
func TestServerChangesTheSpelling(t *testing.T) {
	for _, tc := range spellings {
		eachMode(t, func(t *testing.T, restart bool) {
			for _, edited := range []bool{false, true} {
				t.Run(fmt.Sprintf("%s, edited here %v", tc.name, edited), func(t *testing.T) {
					r := newRig(t)
					write(t, filepath.Join(r.dir, filepath.FromSlash(tc.old)), "text\n")
					c := r.client(t, restart)
					r.removeRemote(t, "/"+path.Dir(tc.old))
					r.putRemote(t, "/"+tc.new, "text\n")
					if edited {
						write(t, filepath.Join(r.dir, filepath.FromSlash(tc.old)), "edited here\n")
					}
					for range 3 {
						c.next(t)
					}
					here, there := composed(listing(t, r.dir)), composed(r.branchListing(t))
					if !edited {
						want(t, "directory", here, path.Dir(tc.old)+"/", composed(tc.old)+": text")
						want(t, "branch", there, path.Dir(tc.new)+"/", composed(tc.new)+": text")
					} else if !strings.Contains(here, ": edited here") || lower(here) != lower(there) {
						t.Errorf("directory:\n%s\nbranch:\n%s", indent(here), indent(there))
					}
				})
			}
		})
	}
}

// A directory that is on the branch already, in another spelling. Where case matters, the branch's is a second one here,
// and the file that is in both is named.
func TestFirstSyncWithAnotherSpelling(t *testing.T) {
	r := newRig(t)
	two := !oneFile(t, "docs", "Docs")
	write(t, filepath.Join(r.dir, "docs", "mine.md"), "mine\n")
	write(t, filepath.Join(r.dir, "docs", "both.md"), "here\n")
	r.putRemote(t, "/Docs/theirs.md", "theirs\n")
	r.putRemote(t, "/Docs/both.md", "there\n")
	c := r.client(t, false)
	for range 3 {
		if two {
			want(t, "directory", listing(t, r.dir), "docs/", "docs/both.md: here", "docs/mine.md: mine",
				"Docs/", "Docs/both.md: there", "Docs/theirs.md: theirs")
			want(t, "branch", r.branchListing(t), "Docs/", "Docs/both.md: there", "Docs/mine.md: mine", "Docs/theirs.md: theirs")
			if got := notSynced(c.next(t)); got != "/docs/both.md" {
				t.Errorf("not synced = %q, want the file whose name is taken", got)
			}
			continue
		}
		all := []string{"/", "/both (conflict).md: here", "/both.md: there", "/mine.md: mine", "/theirs.md: theirs"}
		for _, side := range []struct{ name, dir, got string }{{"directory", "docs", listing(t, r.dir)}, {"branch", "Docs", r.branchListing(t)}} {
			var lines []string
			for _, l := range all {
				lines = append(lines, side.dir+l)
			}
			want(t, side.name, side.got, lines...)
		}
		c.next(t)
	}
}

// Two files here whose names are one name for the server: the first is synced, the other is reported and left alone. It
// must not replace the first one.
func TestTwoFilesWithOneNameOnTheServer(t *testing.T) {
	full := "\uff41.txt" // a full-width a
	if oneFile(t, "a.txt", full) {
		t.Skip("one file here too")
	}
	eachMode(t, func(t *testing.T, restart bool) {
		r := newRig(t)
		write(t, filepath.Join(r.dir, "a.txt"), "one\n")
		write(t, filepath.Join(r.dir, full), "two\n")
		c := r.client(t, restart)
		for range 3 {
			res := c.next(t)
			want(t, "directory", listing(t, r.dir), "a.txt: one", full+": two")
			want(t, "branch", r.branchListing(t), "a.txt: one")
			if got := notSynced(res); got != "/"+full {
				t.Errorf("not synced = %v", got)
			}
		}
		remove(t, filepath.Join(r.dir, "a.txt"))
		c.next(t)
		c.next(t)
		want(t, "directory", listing(t, r.dir), full+": two")
		want(t, "branch", r.branchListing(t), "a.txt: two") // The server keeps the name it has.
	})
}
