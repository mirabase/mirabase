// Package confine writes below a directory without following a symlink.
//
// os.Root refuses a path that leaves the directory, but it follows a link whose target is inside, such as one into .git.
// Paths and links that come from the server need this check as well.
package confine

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strings"
)

// ErrSymlink means that a parent of a path is a symlink.
var ErrSymlink = errors.New("traverses symlink")

// Parents returns an error if a parent of rel, a slash-separated path below root, is a symlink. A parent that does not
// exist is not an error.
func Parents(root *os.Root, rel string) error {
	for i, c := range rel {
		if c != '/' {
			continue
		}
		fi, err := root.Lstat(rel[:i])
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if fi.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w %q", ErrSymlink, rel[:i])
		}
	}
	return nil
}

// MkdirAll creates the directory rel and its parents. None of them may be a symlink.
func MkdirAll(root *os.Root, rel string) error {
	if rel == "." {
		return nil
	}
	if err := Parents(root, strings.TrimSuffix(rel, "/")+"/"); err != nil {
		return err
	}
	return root.MkdirAll(rel, 0o755)
}
