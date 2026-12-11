//go:build !windows

package main

import (
	"os"
	"syscall"
)

// ownedByCurrentUser reports whether the file info describes a file the user running this process owns.
func ownedByCurrentUser(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(stat.Uid) == os.Getuid()
}
