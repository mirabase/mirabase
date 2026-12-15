package workspace

import (
	"context"
	"os"
	"testing"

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
