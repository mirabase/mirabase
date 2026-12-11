//go:build !windows

package main

import (
	"io"
	"io/fs"
	"os"
	"syscall"
	"testing"
	"time"
)

type statInfo struct{ stat *syscall.Stat_t }

func (i statInfo) Name() string       { return "root-key.json" }
func (i statInfo) Size() int64        { return 0 }
func (i statInfo) Mode() fs.FileMode  { return 0o600 }
func (i statInfo) ModTime() time.Time { return time.Time{} }
func (i statInfo) IsDir() bool        { return false }
func (i statInfo) Sys() any           { return i.stat }

func TestSelfHostKeyOfAnotherUserIsRefused(t *testing.T) {
	if !ownedByCurrentUser(statInfo{&syscall.Stat_t{Uid: uint32(os.Getuid())}}) {
		t.Error("a file of the current user was refused")
	}
	if ownedByCurrentUser(statInfo{&syscall.Stat_t{Uid: uint32(os.Getuid()) + 1}}) {
		t.Error("a file of another user was accepted")
	}
	// A real file written by this test belongs to the current user.
	root := selfHostCheckout(t, 0o600, "http://127.0.0.1:1")
	t.Setenv("MIRABASE_API_KEY", "")
	t.Setenv("MIRABASE_API_URL", "")
	if _, err := webClient(root, io.Discard); err != nil {
		t.Fatal(err)
	}
}
