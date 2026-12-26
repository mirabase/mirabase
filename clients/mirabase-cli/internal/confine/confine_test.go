package confine

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestParentsAndMkdirAll(t *testing.T) {
	dir := t.TempDir()
	for _, d := range []string{"real/sub", ".git/hooks"} {
		if err := os.MkdirAll(filepath.Join(dir, filepath.FromSlash(d)), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for name, target := range map[string]string{"in": ".git/hooks", "out": t.TempDir(), "dangling": "nowhere", "real/up": "../.git"} {
		if err := os.Symlink(target, filepath.Join(dir, filepath.FromSlash(name))); err != nil {
			t.Fatal(err)
		}
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()

	// The last name of a path is not a parent, so a link there is allowed.
	for _, p := range []string{"x", "real/sub/x", "missing/a/b", "in", "real/up"} {
		if err := Parents(root, p); err != nil {
			t.Errorf("Parents(%s) = %v", p, err)
		}
	}
	for _, p := range []string{"in/x", "out/x", "out/a/b", "dangling/x", "real/up/hooks/x"} {
		if err := Parents(root, p); !errors.Is(err, ErrSymlink) {
			t.Errorf("Parents(%s) = %v, want ErrSymlink", p, err)
		}
	}
	for _, p := range []string{".", "real/sub", "real/new/deep"} {
		if err := MkdirAll(root, p); err != nil {
			t.Errorf("MkdirAll(%s) = %v", p, err)
		}
	}
	for _, p := range []string{"in", "in/new", "real/up/new", "dangling/new"} {
		if err := MkdirAll(root, p); !errors.Is(err, ErrSymlink) {
			t.Errorf("MkdirAll(%s) = %v, want ErrSymlink", p, err)
		}
	}
	if ents, _ := os.ReadDir(filepath.Join(dir, ".git", "hooks")); len(ents) != 0 {
		t.Errorf("created through a link: %v", ents)
	}
}
