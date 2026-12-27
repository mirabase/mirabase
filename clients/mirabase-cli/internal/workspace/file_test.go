package workspace

import (
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
)

func TestSyncRetriesFailedJournalWrite(t *testing.T) {
	t.Run("append", func(t *testing.T) { testSyncRetry(t, false) })
	t.Run("replace queued put", func(t *testing.T) { testSyncRetry(t, true) })
}

func testSyncRetry(t *testing.T, priorWrite bool) {
	ctx := context.Background()
	cfg := Config{Meta: &Meta{Space: "s", Branch: "b", Mode: "mount"}, StateDir: t.TempDir()}
	w, err := Open(cfg)
	if err != nil {
		t.Fatal(err)
	}
	f, err := w.Create(ctx, "/notes.md", 0o644, os.O_WRONLY|os.O_CREATE)
	if err != nil {
		t.Fatal(err)
	}
	if priorWrite {
		if _, err := f.WriteAt(ctx, []byte("first"), 0); err != nil {
			t.Fatal(err)
		}
		if err := f.Sync(); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.WriteAt(ctx, []byte("draft"), 0); err != nil {
		t.Fatal(err)
	}
	// Fail the cancellation or append after the cache has accepted the bytes.
	if err := w.j.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Sync(); err == nil {
		t.Fatal("fsync succeeded with a closed journal")
	}
	w.j, _, err = journal.Open(w.journalDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}

	recovered, err := Open(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer recovered.Close()
	if len(recovered.queue) != 1 {
		t.Fatalf("recovered %d writes, want one", len(recovered.queue))
	}
	op := recovered.queue[0]
	if op.Kind != journal.OpPut || op.Path != "/notes.md" || op.Size != 5 {
		t.Fatalf("recovered unexpected write: %+v", op.Op)
	}
	b, err := os.ReadFile(recovered.store.ObjectPath(op.SHA256))
	if err != nil || string(b) != "draft" {
		t.Fatalf("recovered content %q, %v", b, err)
	}
}

// An editor saves by writing a temporary file and renaming it over the target. If the journal has room for a small
// cancel record but not for a write record, the rename fails and the temporary file's write must stay in the journal.
func TestRenameKeepsQueuedPutWhenJournalIsFull(t *testing.T) {
	ctx := context.Background()
	cfg := Config{Meta: &Meta{Space: "s", Branch: "b", Mode: "mount"}, StateDir: t.TempDir()}
	w, err := Open(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	f, err := w.Create(ctx, "/a.tmp", 0o644, os.O_WRONLY|os.O_CREATE)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt(ctx, []byte("saved"), 0); err != nil {
		t.Fatal(err)
	}
	if err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	pending := func(wantPath string) {
		t.Helper()
		ops, err := journal.ReadPending(w.journalDir())
		if err != nil {
			t.Fatal(err)
		}
		if len(ops) != 1 || ops[0].Kind != journal.OpPut || ops[0].Path != wantPath {
			t.Fatalf("journal holds %d writes, want one put of %s: %+v", len(ops), wantPath, ops)
		}
		b, err := os.ReadFile(w.store.ObjectPath(ops[0].SHA256))
		if err != nil || string(b) != "saved" {
			t.Fatalf("journalled content %q, %v", b, err)
		}
		if len(w.queue) != 1 || w.queue[0].Seq != ops[0].Seq {
			t.Fatalf("queue does not match the journal: %d writes", len(w.queue))
		}
	}
	pending("/a.tmp")

	st, err := os.Stat(filepath.Join(w.journalDir(), "wal.log"))
	if err != nil {
		t.Fatal(err)
	}
	// A cancel record is about 30 bytes, a write record over 100.
	restore := limitFileSize(t, uint64(st.Size())+64)
	err = w.Rename(ctx, "/a.tmp", "/a.txt", false)
	restore()
	if err == nil {
		t.Fatal("rename succeeded with a full journal")
	}
	pending("/a.tmp")

	if err := w.Rename(ctx, "/a.tmp", "/a.txt", false); err != nil {
		t.Fatal(err)
	}
	pending("/a.txt")
}

// A rename that cannot be written to the journal puts everything back, in every direction between the branch and the local
// store.
func TestRenameThatFailsMovesNothing(t *testing.T) {
	ctx := context.Background()
	w, err := Open(Config{Meta: &Meta{Space: "s", Branch: "b", Mode: "mount"}, StateDir: t.TempDir(), LocalIgnored: true, RevalidateTTL: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	w.lastSync.Store(time.Now().UnixNano()) // There is no server to ask.
	save := func(p, text string) {
		t.Helper()
		f, err := w.Create(ctx, p, 0o644, os.O_WRONLY|os.O_CREATE)
		if err != nil {
			t.Fatal(p, err)
		}
		if _, err := f.WriteAt(ctx, []byte(text), 0); err != nil {
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
	}
	read := func(p string) string {
		f, err := w.Open(ctx, p, os.O_RDONLY)
		if err != nil {
			return err.Error()
		}
		defer f.Close()
		b := make([]byte, 100)
		n, _ := f.ReadAt(ctx, b, 0)
		return string(b[:n])
	}
	for _, from := range []string{"/from", "/from.tmp"} {
		for _, to := range []string{"/to", "/to.tmp"} {
			if from == "/from.tmp" && to == "/to.tmp" {
				continue // One rename of the file system.
			}
			for _, there := range []bool{false, true} {
				must := func(err error) {
					t.Helper()
					if err != nil {
						t.Fatal(from, to, err)
					}
				}
				must(w.Mkdir(from))
				must(w.Mkdir(from + "/sub"))
				paths := []string{"/a.md", "/.env", "/sub/b.md", "/sub/.env"}
				for _, p := range paths {
					save(from+p, p)
				}
				save(from+"-f"+filepath.Ext(from), "new")
				if there {
					must(w.Mkdir(to))
					save(to+"-f"+filepath.Ext(to), "old")
				}
				// The journal takes no record.
				must(w.j.Close())
				if err := w.Rename(ctx, from, to, false); err == nil {
					t.Fatalf("%s to %s: no error", from, to)
				}
				if err := w.Rename(ctx, from+"-f"+filepath.Ext(from), to+"-f"+filepath.Ext(to), false); err == nil {
					t.Fatalf("file %s to %s: no error", from, to)
				}
				w.j, _, err = journal.Open(w.journalDir())
				must(err)
				for _, p := range paths {
					if got := read(from + p); got != p {
						t.Errorf("%s to %s (there: %v): %s = %q", from, to, there, p, got)
					}
				}
				if got := read(from + "-f" + filepath.Ext(from)); got != "new" {
					t.Errorf("%s to %s: file = %q", from, to, got)
				}
				ents, _ := w.ReadDir(to)
				if _, err := w.Stat(ctx, to); (err == nil) != there || len(ents) != 0 {
					t.Errorf("%s to %s (there: %v): the target has %v, %v", from, to, there, ents, err)
				}
				if there {
					if got := read(to + "-f" + filepath.Ext(to)); got != "old" {
						t.Errorf("%s to %s: file there = %q", from, to, got)
					}
				}
				// Nothing is in the way of another try.
				must(w.Rename(ctx, from, to, false))
				must(w.Rename(ctx, from+"-f"+filepath.Ext(from), to+"-f"+filepath.Ext(to), false))
				for _, p := range paths {
					if got := read(to + p); got != p {
						t.Errorf("%s to %s, again: %s = %q", from, to, p, got)
					}
					must(w.Unlink(to + p))
				}
				must(w.Rmdir(to + "/sub"))
				must(w.Rmdir(to))
				must(w.Unlink(to + "-f" + filepath.Ext(to)))
			}
		}
	}
}

// limitFileSize makes writes past size fail with EFBIG, as a full disk fails them with ENOSPC.
func limitFileSize(t *testing.T, size uint64) func() {
	t.Helper()
	var old syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_FSIZE, &old); err != nil {
		t.Fatal(err)
	}
	lim := old
	lim.Cur = size
	if err := syscall.Setrlimit(syscall.RLIMIT_FSIZE, &lim); err != nil {
		t.Fatal(err)
	}
	restore := func() {
		if err := syscall.Setrlimit(syscall.RLIMIT_FSIZE, &old); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(restore)
	return restore
}
