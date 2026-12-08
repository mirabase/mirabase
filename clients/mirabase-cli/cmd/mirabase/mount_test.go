package main

import (
	"strings"
	"testing"
)

func TestMountFailedHint(t *testing.T) {
	if got := mountFailedHint("darwin"); !strings.Contains(got, "macFUSE") || !strings.Contains(got, "FUSE-T is not supported") {
		t.Errorf("darwin hint %q does not name macFUSE and FUSE-T", got)
	}
	if got := mountFailedHint("linux"); !strings.Contains(got, "/dev/fuse") || !strings.Contains(got, "mirabase sync") {
		t.Errorf("linux hint %q does not name /dev/fuse and mirabase sync", got)
	}
}
