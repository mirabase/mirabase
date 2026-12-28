package main

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestUnmountTargetGuardsLeadingDash(t *testing.T) {
	t.Chdir(t.TempDir())
	for _, name := range []string{"-dash-dir", "--flag-dir"} {
		got := unmountTarget(name)
		if strings.HasPrefix(got, "-") {
			t.Errorf("unmountTarget(%q) = %q, still starts with '-'", name, got)
		}
		if filepath.Base(got) != name {
			t.Errorf("unmountTarget(%q) = %q, base %q", name, got, filepath.Base(got))
		}
	}
	for _, unchanged := range []string{"help", "./-dash-dir", "/mnt/space", ""} {
		if got := unmountTarget(unchanged); got != unchanged {
			t.Errorf("unmountTarget(%q) = %q, want unchanged", unchanged, got)
		}
	}
}

func TestMountFailedHint(t *testing.T) {
	if got := mountFailedHint("darwin"); !strings.Contains(got, "macFUSE") || !strings.Contains(got, "FUSE-T is not supported") {
		t.Errorf("darwin hint %q does not name macFUSE and FUSE-T", got)
	}
	if got := mountFailedHint("linux"); !strings.Contains(got, "/dev/fuse") || !strings.Contains(got, "mirabase sync") {
		t.Errorf("linux hint %q does not name /dev/fuse and mirabase sync", got)
	}
}
