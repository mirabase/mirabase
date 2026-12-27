package workspace

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/ignore"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/logx"
)

// errScanned means that the directory was looked at again, or has to be: the writes to send are picked anew.
var errScanned = errors.New("the directory changed")

// folderHolds makes sure that sync has looked at its directory and at the Space's rules before batch is sent.
func (w *Workspace) folderHolds(ctx context.Context, batch []*qop) error {
	if w.Stale == nil {
		return nil
	}
	ops := make([]*journal.Op, len(batch))
	for i, q := range batch {
		ops[i] = q.Op
	}
	if !w.Stale(ops) {
		return nil
	}
	// The scan takes back writes, which it cannot while they are being sent.
	w.mu.Lock()
	w.releaseLocked(batch)
	w.mu.Unlock()
	if err := w.Rescan(ctx, ops); err != nil {
		return err
	}
	return errScanned
}

// releaseLocked marks batch as waiting again.
func (w *Workspace) releaseLocked(batch []*qop) {
	for _, q := range batch {
		if !q.inflight {
			continue
		}
		q.inflight = false
		w.inflight[q.Path]--
		if q.To != "" {
			w.inflight[q.To]--
		}
	}
}

func (w *Workspace) kickNow() {
	select {
	case w.kick <- struct{}{}:
	default:
	}
}

// KindNone stands for nothing at a path.
const KindNone Kind = -1

// CancelQueued takes back the waiting writes that drop selects, and returns them. One that is being sent goes on. With an
// error, the others still wait.
func (w *Workspace) CancelQueued(drop func(*journal.Op) bool) (out []*journal.Op, err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, q := range slices.Clone(w.queue) {
		if q.inflight || !drop(q.Op) {
			continue
		}
		if err = w.cancelQueuedLocked(q); err != nil {
			err = fmt.Errorf("write journal: %w", err)
			break
		}
		out = append(out, q.Op)
	}
	if len(out) > 0 {
		w.refused = true // The tree shows what they wrote; ForgetRefused reads it again.
		w.cond.Broadcast()
	}
	return out, err
}

// Queued returns those of ops that still wait or are being sent.
func (w *Workspace) Queued(ops []*journal.Op) (out []*journal.Op) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, op := range ops {
		if slices.ContainsFunc(w.queue, func(q *qop) bool { return q.Seq == op.Seq }) {
			out = append(out, op)
		}
	}
	return out
}

// NoAnswer is an error of Rescan that goes when the server answers again.
type NoAnswer struct{ Err error }

func (e NoAnswer) Error() string { return e.Err.Error() }
func (e NoAnswer) Unwrap() error { return e.Err }

func hashOf(text string) string {
	h := sha256.Sum256([]byte(text))
	return hex.EncodeToString(h[:])
}

// ReadRemote reads a small file from the server, past the tree and the cache. The kind is KindNone when nothing is there.
// A text of known is told by its hash and not downloaded: an engine before 0.12.0 can refuse to read content that two
// files share.
func (w *Workspace) ReadRemote(ctx context.Context, p string, known ...string) ([]byte, Kind, error) {
	n, err := w.api.StatTree(ctx, w.space, w.brch, p)
	if api.StatusOf(err) == http.StatusNotFound {
		return nil, KindNone, nil
	}
	if err != nil {
		return nil, KindNone, err
	}
	switch n.Kind {
	case "dir":
		return nil, KindDir, nil
	case "symlink":
		return nil, KindSymlink, nil
	}
	for _, text := range known {
		if n.SHA256 == hashOf(text) {
			return []byte(text), KindFile, nil
		}
	}
	r, err := w.getFile(ctx, n.Path, api.GetOptions{Branch: w.brch})
	if err != nil {
		if w.emptyThere(ctx, n.Path) {
			return nil, KindFile, nil
		}
		return nil, KindNone, err
	}
	defer r.Body.Close()
	b, err := io.ReadAll(r.Body)
	return b, KindFile, err
}

// emptyThere reports whether the server says that a file that it did not send is empty. The tree has no hash and no size
// for a file of main.
func (w *Workspace) emptyThere(ctx context.Context, p string) bool {
	m, err := w.api.HeadFile(ctx, w.space, w.brch, p)
	return err == nil && m.Size == 0
}

// firstRules loads the rules of a mount before anything is sent. One that writes does not start without them.
func (w *Workspace) firstRules(ctx context.Context) error {
	if !w.cfg.LocalIgnored {
		return nil
	}
	w.mu.Lock()
	n := w.lookupLocked(rulesPath)
	w.mu.Unlock()
	if n == nil {
		return nil
	}
	b, err := w.readNodeBytes(ctx, n)
	if err == nil {
		err = w.useRules(string(b))
	}
	if err == nil || w.emptyThere(ctx, rulesPath) {
		return nil
	}
	if w.cfg.ReadOnly {
		logx.Printf("reading %s failed, using the default rules only: %v", ignore.FileName, err)
		return nil
	}
	return fmt.Errorf("the rules in the Space cannot be read, so files that they leave out could be uploaded: %w. Correct %s there, or mount with --read-only", err, rulesPath)
}
