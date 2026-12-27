package syncer

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
)

func TestJudge(t *testing.T) {
	p := func(s string) *string { return &s }
	h := func(s string) string { return hashOf(&s) }
	for name, c := range map[string]struct {
		here, space *string
		st          rulesState
		want        verdict
	}{
		"none at all":                     {nil, nil, rulesState{}, upload},
		"none in the Space":               {p("a/"), nil, rulesState{}, upload},
		"the same":                        {p("a/"), p("a/"), rulesState{}, upload},
		"the empty file here was deleted": {nil, p(""), rulesState{Last: p("")}, upload},
		"an empty file in the Space, never one here": {nil, p(""), rulesState{}, take},
		"edited here":                              {p("a/\nb/"), p("a/"), rulesState{Last: p("a/"), Base: h("a/")}, upload},
		"weaker here by an edit":                   {p(""), p("a/"), rulesState{Last: p("a/"), Base: h("a/")}, upload},
		"held before and not edited since":         {p("a/"), p("b/"), rulesState{Last: p("a/"), Base: h("b/"), Asked: h("a/")}, hold},
		"held before and edited since":             {p("a/\n#"), p("b/"), rulesState{Last: p("a/"), Base: h("b/"), Asked: h("a/")}, upload},
		"held with none here, one saved since":     {p("a/"), p("b/\n!c"), rulesState{Base: h("b/\n!c"), Asked: "none"}, upload},
		"more in the Space":                        {p("a/"), p("a/\nb/"), rulesState{Last: p("a/"), Base: h("a/")}, take},
		"more in the Space, which was held before": {p("a/"), p("a/\nb/"), rulesState{Last: p("a/"), Base: h("a/\nb/"), Asked: h("a/")}, take},
		"none here":                                {nil, p("a/"), rulesState{}, take},
		"less in the Space":                        {p("a/\nb/"), p("a/"), rulesState{Last: p("a/\nb/"), Base: h("a/\nb/")}, hold},
		"empty in the Space":                       {p("a/"), p(""), rulesState{Last: p("a/"), Base: h("a/")}, hold},
		"others in the Space":                      {p("a/"), p("b/"), rulesState{}, hold},
		"brings something back in the Space":       {p("a/"), p("a/\n!a/b"), rulesState{Last: p("a/"), Base: h("a/")}, hold},
		"both changed":                             {p("a/\nc/"), p("a/\nb/"), rulesState{Last: p("a/"), Base: h("a/")}, hold},
		"not text in the Space":                    {p("a/"), p("\xff\xfe"), rulesState{Last: p("a/"), Base: h("a/")}, hold},
		"not text in the Space, edited here":       {p("a/\nb/"), p("\xff\xfe"), rulesState{Last: p("a/"), Base: h("\xff\xfe"), Asked: h("a/")}, upload},
	} {
		if got := judge(c.here, c.space, c.st); got != c.want {
			t.Errorf("%s: %d, want %d", name, got, c.want)
		}
	}
}

// A write goes only when its file is still where the scan found it, on every level and not by way of a link.
func TestScannedHolds(t *testing.T) {
	put := &journal.Op{Kind: journal.OpPut, Path: "/A/b/c.md", SHA256: "sha"}
	for name, c := range map[string]struct {
		change func(dir string) error
		want   bool
	}{
		"nothing": {func(string) error { return nil }, true},
		"gone":    {func(dir string) error { return os.Remove(filepath.Join(dir, "a/b/c.md")) }, false},
		"a link for the file": {func(dir string) error {
			return errors.Join(os.Rename(filepath.Join(dir, "a/b/c.md"), filepath.Join(dir, "x.md")), os.Symlink("../../x.md", filepath.Join(dir, "a/b/c.md")))
		}, false},
		"a link for its folder": {func(dir string) error {
			return errors.Join(os.Rename(filepath.Join(dir, "a/b"), filepath.Join(dir, "x")), os.Symlink("../x", filepath.Join(dir, "a/b")))
		}, false},
		"another file in its place": {func(dir string) error {
			other := filepath.Join(dir, "x.md")
			return errors.Join(os.WriteFile(other, nil, 0o644), os.Rename(other, filepath.Join(dir, "a/b/c.md")))
		}, false},
		"moved away, and another file in its place": {func(dir string) error {
			file := filepath.Join(dir, "a/b/c.md")
			return errors.Join(os.Rename(file, filepath.Join(dir, "x.md")), os.WriteFile(file, nil, 0o644))
		}, false},
		"a link higher up": {func(dir string) error {
			return errors.Join(os.Rename(filepath.Join(dir, "a"), filepath.Join(dir, "x")), os.Symlink("x", filepath.Join(dir, "a")))
		}, false},
	} {
		dir := t.TempDir()
		file := filepath.Join(dir, "a/b/c.md")
		if err := errors.Join(os.MkdirAll(filepath.Dir(file), 0o755), os.WriteFile(file, nil, 0o644)); err != nil {
			t.Fatal(err)
		}
		open, err := os.Open(file)
		if err != nil {
			t.Fatal(err)
		}
		defer open.Close()
		read, err := open.Stat()
		if err := errors.Join(err, c.change(dir)); err != nil {
			t.Fatal(err)
		}
		sc := &scanned{from: map[string]string{"/a/b/c.md": file}, read: map[string]readFile{"/a/b/c.md": {FileInfo: read, sha: "sha"}}}
		if got := sc.holds(dir, put); got != c.want {
			t.Errorf("%s: %v, want %v", name, got, c.want)
		}
		// Only a file that is still open shows whether it is gone for good or was moved.
		sc.read["/a/b/c.md"] = readFile{FileInfo: read, sha: "sha", open: open}
		if got, want := sc.holds(dir, put), c.want || name == "another file in its place"; got != want {
			t.Errorf("%s, with the file open: %v, want %v", name, got, want)
		}
		if sc.holds(dir, &journal.Op{Kind: journal.OpPut, Path: put.Path, SHA256: "older"}) {
			t.Errorf("%s: a write that waits since before the scan read the file", name)
		}
	}
	if (&scanned{}).holds(t.TempDir(), put) {
		t.Error("a file that the scan did not find")
	}
}
