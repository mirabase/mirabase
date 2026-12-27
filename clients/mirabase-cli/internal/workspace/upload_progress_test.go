package workspace_test

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
	"github.com/mirabase/mirabase/clients/mirabase-cli/test/fakeserver"
)

// refuseParts answers requests for part URLs with status, after the upload session was created, until open is set.
func refuseParts(status int, code string, asked *atomic.Int32, open *atomic.Bool) http.Handler {
	fake := fakeserver.New(fakeserver.Options{Key: "k"})
	return http.HandlerFunc(func(rw http.ResponseWriter, req *http.Request) {
		if !open.Load() && req.Method == http.MethodPost && strings.HasPrefix(req.URL.Path, "/v2/uploads/") && strings.HasSuffix(req.URL.Path, "/parts") {
			rw.Header().Set("Content-Type", "application/json")
			rw.WriteHeader(status)
			_, _ = rw.Write([]byte(`{"error":{"code":"` + code + `","message":"no"}}`))
			asked.Add(1)
			return
		}
		fake.ServeHTTP(rw, req)
	})
}

// saveLarge writes a file just over the size that is sent in parts.
func saveLarge(t *testing.T, w *workspace.Workspace, p string) {
	t.Helper()
	f, err := w.Create(context.Background(), p, 0o644, os.O_CREATE|os.O_WRONLY)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt(context.Background(), []byte("x"), workspace.PutLimit); err != nil {
		t.Fatal(err)
	}
	if err := f.Flush(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
}

func progressFiles(t *testing.T, r *rig) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(r.state, "journal", "upload-*.json"))
	if err != nil {
		t.Fatal(err)
	}
	return files
}

// The progress of an upload lets it go on after a kill. Once the server refused the file for good, nothing reads it.
func TestRefusedUploadLeavesNoProgress(t *testing.T) {
	var asked atomic.Int32
	var open atomic.Bool
	r := newRigWith(t, refuseParts(http.StatusForbidden, "forbidden", &asked, &open))
	w := r.open(t)
	defer w.Close()
	saveLarge(t, w, "/large.bin")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if res := w.Drain(ctx, false); len(res.Failed) != 1 {
		t.Fatalf("the upload was not refused: %+v", res)
	}
	if asked.Load() == 0 {
		t.Fatal("the upload never got as far as its parts")
	}
	if left := progressFiles(t, r); len(left) != 0 {
		t.Fatalf("progress left behind: %v", left)
	}
}

func TestDeletedFileLeavesNoUploadProgress(t *testing.T) {
	var asked atomic.Int32
	var open atomic.Bool
	r := newRigWith(t, refuseParts(http.StatusServiceUnavailable, "unavailable", &asked, &open))
	w := r.open(t)
	defer w.Close()
	saveLarge(t, w, "/large.bin")
	deadline := time.Now().Add(20 * time.Second)
	for len(progressFiles(t, r)) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("the upload never started")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := w.Unlink("/large.bin"); err != nil {
		t.Fatal(err)
	}
	// A deletion during a request is queued behind it instead of cancelling the upload, which then has to finish.
	open.Store(true)
	drain(t, w)
	if left := progressFiles(t, r); len(left) != 0 {
		t.Fatalf("progress left behind: %v", left)
	}
}
