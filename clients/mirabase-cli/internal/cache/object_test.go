package cache

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The server names the content of a file by its sha256. Anything else is not an object: a path would name a file outside
// the cache.
func TestHasTakesOnlyADigest(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "outside"), []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := Open(filepath.Join(dir, "cache"))
	if err != nil {
		t.Fatal(err)
	}
	sha, _, err := s.Ingest(strings.NewReader("content"), false)
	if err != nil {
		t.Fatal(err)
	}
	if !s.Has(sha) {
		t.Error("a stored object is not found")
	}
	for _, bad := range []string{"", ".", "../../outside", sha[:62] + "..", sha + "/../" + sha, strings.Repeat("0", 64)} {
		if s.Has(bad) {
			t.Errorf("%q is taken for an object", bad)
		}
	}
}
