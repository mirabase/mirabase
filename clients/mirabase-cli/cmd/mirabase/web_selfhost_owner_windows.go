//go:build windows

package main

import "os"

// ownedByCurrentUser is always true on Windows: who may read a file there is governed by the folder's access control
// list, not by an owner and mode bits.
func ownedByCurrentUser(os.FileInfo) bool {
	return true
}
