package workspace

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/logx"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
)

type qop struct {
	*journal.Op
	at       time.Time
	inflight bool
	// reached means that this write or one before it may have put something at Path on the server, so that a delete that
	// follows has to be sent.
	reached bool
}

// makes reports whether q leaves something at p.
func makes(q *journal.Op, p string) bool {
	return q.Kind == journal.OpRename && pathkey.Within(p, q.To) || q.Kind != journal.OpRename && q.Kind != journal.OpDelete && q.Path == p
}

func opTouches(q *journal.Op, p string) bool {
	switch q.Kind {
	case journal.OpRename:
		return pathkey.Within(p, q.Path) || pathkey.Within(q.Path, p) ||
			pathkey.Within(p, q.To) || pathkey.Within(q.To, p)
	case journal.OpDelete:
		return pathkey.Within(p, q.Path) || pathkey.Within(q.Path, p)
	}
	return false
}

// pendingLocked reports whether the path has writes not yet uploaded, including a pending rename or delete of a parent
// directory.
func (w *Workspace) pendingLocked(p string) bool {
	for _, q := range w.queue {
		if q.Path == p || q.To == p || opTouches(q.Op, p) {
			return true
		}
	}
	return false
}

func (w *Workspace) cancelQueuedLocked(q *qop) error {
	if err := w.j.Cancel(q.Seq); err != nil {
		// The journal will still replay this write. Keep it queued and pinned so a retry can cancel it.
		return err
	}
	if q.SHA256 != "" {
		w.store.Unpin(q.SHA256)
	}
	os.Remove(w.progressPath(q.Op))
	w.removeQueuedLocked(q)
	return nil
}

// arrivedLocked notes that a rename took n, now at p, to the server, with what it holds. What was made under the old name
// has not been noted yet, and what has writes that wait is noted when they are done.
func (w *Workspace) arrivedLocked(n *Node, p string) {
	n.Remote = true
	for _, k := range n.kids {
		if c := pathkey.Join(p, k.name); !k.virtual && !k.dirty && !w.pendingLocked(c) {
			w.arrivedLocked(k, c)
		}
	}
}

// coalesceLocked merges op with writes that have not started uploading. An editor saves by writing a temporary file and
// renaming it over the target; without merging, the temporary file would be uploaded too. It returns the operations to
// enqueue, possibly none, and the queued writes they replace.
func (w *Workspace) coalesceLocked(op *journal.Op) (ops []*journal.Op, replaced []*qop) {
	switch op.Kind {
	case journal.OpPut, journal.OpSymlink:
		for i := len(w.queue) - 1; i >= 0; i-- {
			q := w.queue[i]
			if q.inflight {
				break
			}
			if q.Path == op.Path && (q.Kind == journal.OpPut || q.Kind == journal.OpSymlink || q.Kind == journal.OpChmod) {
				if q.Kind != journal.OpChmod {
					op.Created = op.Created || q.Created
				}
				replaced = append(replaced, q)
				continue
			}
			if opTouches(q.Op, op.Path) {
				break
			}
		}
	case journal.OpDelete:
		created := false
		for i := len(w.queue) - 1; i >= 0; i-- {
			q := w.queue[i]
			if q.inflight {
				break
			}
			if op.Recursive && q.Path != op.Path && pathkey.Within(q.Path, op.Path) && q.Kind != journal.OpRename {
				// What waits in the folder goes with it. Left in the queue it would make the folder again.
				replaced = append(replaced, q)
				continue
			}
			if q.Path == op.Path && (q.Kind == journal.OpPut || q.Kind == journal.OpSymlink ||
				q.Kind == journal.OpChmod || q.Kind == journal.OpMkdir) {
				replaced = append(replaced, q)
				if q.Kind == journal.OpChmod {
					continue
				}
				created = q.Created && !q.reached
				break
			}
			if opTouches(q.Op, op.Path) {
				break
			}
		}
		if created {
			return nil, replaced
		}
	case journal.OpChmod:
		for i := len(w.queue) - 1; i >= 0; i-- {
			q := w.queue[i]
			if q.inflight {
				break
			}
			if q.Path == op.Path && q.Kind == journal.OpPut {
				next := *q.Op
				next.Mode = op.Mode
				return []*journal.Op{&next}, []*qop{q}
			}
			if opTouches(q.Op, op.Path) {
				break
			}
		}
	case journal.OpRename:
		for i := len(w.queue) - 1; i >= 0; i-- {
			q := w.queue[i]
			if q.inflight {
				break
			}
			if q.Path == op.Path && q.Kind == journal.OpPut {
				next := *q.Op
				next.Path, next.To = op.To, ""
				next.Created = !op.Replace
				if q.Created && !q.reached {
					return []*journal.Op{&next}, []*qop{q}
				}
				return []*journal.Op{{Kind: journal.OpDelete, Path: op.Path}, &next}, []*qop{q}
			}
			if opTouches(q.Op, op.Path) || opTouches(q.Op, op.To) {
				break
			}
		}
	}
	return []*journal.Op{op}, replaced
}

// enqueueLocked coalesces, journals, updates the in-memory tree and wakes the uploader. If journalling fails the tree
// is left unchanged and the error goes back to the writer.
func (w *Workspace) enqueueLocked(op *journal.Op) error {
	applied := *op
	ops, replaced := w.coalesceLocked(op)
	now := time.Now()
	added := make([]*qop, 0, len(ops))
	for _, o := range ops {
		o.Seq = 0
		if err := w.j.Append(o); err != nil {
			// Take back this call's earlier records so the journal again holds only the writes before it.
			for k := len(added) - 1; k >= 0; k-- {
				if e := w.cancelQueuedLocked(added[k]); e != nil {
					logx.Printf("writing the journal failed: %v", e)
				}
			}
			return fmt.Errorf("write journal: %w", err)
		}
		q := &qop{Op: o, at: now, reached: slices.ContainsFunc(w.queue, func(b *qop) bool { return b.reached && makes(b.Op, o.Path) })}
		w.queue = append(w.queue, q)
		added = append(added, q)
		if o.SHA256 != "" {
			w.store.Pin(o.SHA256)
		}
	}
	// Cancel the replaced writes only after their replacements are in the journal. Until then the old writes are what a
	// restart replays; a crash or a failed cancel in between leaves both, replayed in order: an extra upload, never a
	// lost one. With nothing to append, the first cancel is the write the caller depends on.
	done := len(ops) > 0
	for _, q := range replaced {
		if err := w.cancelQueuedLocked(q); err != nil {
			if !done {
				return fmt.Errorf("write journal: %w", err)
			}
			logx.Printf("writing the journal failed: %v", err)
			continue
		}
		done = true
	}
	w.applyOpLocked(&applied)
	select {
	case w.kick <- struct{}{}:
	default:
	}
	return nil
}

// batchable reports whether a put can go in a files/batch request: a new file (so no mode on the server to keep) of
// mode 644, small enough for one item. Whether the content is UTF-8 text is checked when it is read.
func batchable(op *journal.Op) bool {
	return op.Kind == journal.OpPut && op.Created && normMode(op.Mode) == 0o644 && op.Size <= api.BatchMaxItemSize
}

// nextBatchLocked picks the next writes to send. Consecutive new small files go together in one files/batch request
// (batched is true); otherwise up to maxConcurrentWrites puts run in parallel, or one other operation runs alone.
func (w *Workspace) nextBatchLocked(now time.Time) (batch []*qop, batched bool) {
	seen := map[string]bool{}
	var bytes int64
	young := false
	for _, q := range w.queue {
		if q.inflight {
			return nil, false
		}
		if w.hurry.Load() == 0 && !q.at.IsZero() && now.Sub(q.at) < debounce {
			young = true
			break
		}
		if q.Kind != journal.OpPut {
			if len(batch) == 0 {
				batch = append(batch, q)
			}
			break
		}
		if seen[q.Path] {
			break
		}
		if len(batch) == 0 {
			batched = batchable(q.Op)
		}
		if batched {
			if !batchable(q.Op) || len(batch) == api.BatchMaxItems || bytes+q.Size > api.BatchMaxBytes {
				break
			}
		} else if len(batch) == maxConcurrentWrites {
			break
		}
		seen[q.Path] = true
		bytes += q.Size
		batch = append(batch, q)
	}
	if batched && young && len(batch) < api.BatchMaxItems {
		// Writes are still arriving, as during a scan of a new directory: wait to fill the batch.
		return nil, false
	}
	return batch, batched && len(batch) > 1
}

// executeBatch writes new small files with one files/batch request. A file that is not UTF-8 text goes as a put of
// its own. The result holds one ETag or error per operation.
func (w *Workspace) executeBatch(ctx context.Context, ops []*qop) ([]string, []error) {
	etags := make([]string, len(ops))
	errs := make([]error, len(ops))
	var puts []api.BatchPut
	var idx []int
	for i, q := range ops {
		b, err := os.ReadFile(w.store.ObjectPath(q.SHA256))
		if err != nil {
			errs[i] = fmt.Errorf("read content to upload: %w", err)
			continue
		}
		if !utf8.Valid(b) || bytesContainNUL(b) {
			etags[i], errs[i] = w.putFile(ctx, q.Op)
			continue
		}
		head := b
		if len(head) > 512 {
			head = head[:512]
		}
		puts = append(puts, api.BatchPut{Path: q.Path, Content: string(b), MediaType: mediaType(q.Path, head), OccurredAt: q.OccurredAt})
		idx = append(idx, i)
	}
	if len(puts) == 0 {
		return etags, errs
	}
	// The key names the operations, so a retry of the same batch replays it; a different batch gets a different key.
	idem := fmt.Sprintf("mb-%s-b%d-%d-%d", w.cfg.Meta.Instance, ops[idx[0]].Seq, ops[idx[len(idx)-1]].Seq, len(idx))
	got, itemErrs, err := w.api.BatchFiles(ctx, w.space, w.brch, puts, idem)
	for k, i := range idx {
		if err != nil {
			errs[i] = err
			continue
		}
		etags[i], errs[i] = got[k], itemErrs[k]
	}
	return etags, errs
}

func bytesContainNUL(b []byte) bool {
	for _, c := range b {
		if c == 0 {
			return true
		}
	}
	return false
}

// maxConcurrentWrites matches the server's default write concurrency per Space (4). Exceeding it only earns 429s and
// backoff.
const maxConcurrentWrites = 4

func (w *Workspace) uploadLoop() {
	defer w.wg.Done()
	backoff := time.Second
	for {
		w.mu.Lock()
		batch, batched := w.nextBatchLocked(time.Now())
		empty := len(w.queue) == 0
		for _, q := range batch {
			q.inflight = true
			w.inflight[q.Path]++
			if q.To != "" {
				w.inflight[q.To]++
			}
		}
		if len(batch) > 0 {
			moves := slices.DeleteFunc(slices.Clone(batch), func(q *qop) bool { return q.Kind != journal.OpRename })
			for _, o := range w.queue {
				o.reached = o.reached || w.inflight[o.Path] > 0 || slices.ContainsFunc(moves, func(q *qop) bool { return makes(q.Op, o.Path) })
			}
		}
		w.mu.Unlock()
		if len(batch) == 0 {
			wait := debounce / 2
			if empty {
				wait = time.Second
			}
			select {
			case <-w.ctx.Done():
				return
			case <-w.kick:
			case <-time.After(wait):
			}
			continue
		}
		if err := w.folderHolds(w.ctx, batch); err != nil {
			w.mu.Lock()
			w.releaseLocked(batch)
			if !errors.Is(err, errScanned) {
				w.lastErr = err
				// Without an answer from the server the writes wait for it, as after a failed upload.
				if !errors.As(err, new(NoAnswer)) && !isCanceled(err) {
					w.folderHeld = err
				}
			}
			w.cond.Broadcast()
			w.mu.Unlock()
			if errors.Is(err, errScanned) {
				continue
			}
			select {
			case <-w.ctx.Done():
				return
			case <-w.kick:
			case <-time.After(api.Spread(backoff)):
			}
			backoff = min(2*backoff, 30*time.Second)
			continue
		}
		results := make([]error, len(batch))
		etags := make([]string, len(batch))
		if batched {
			etags, results = w.executeBatch(w.ctx, batch)
		} else {
			var wg sync.WaitGroup
			for i, q := range batch {
				wg.Add(1)
				go func() {
					defer wg.Done()
					etags[i], results[i] = w.execute(w.ctx, q.Op)
				}()
			}
			wg.Wait()
		}
		var wait time.Duration
		retried := false
		progressed := false
		w.mu.Lock()
		for i, q := range batch {
			q.inflight = false
			w.inflight[q.Path]--
			if q.To != "" {
				w.inflight[q.To]--
			}
			err := results[i]
			switch {
			case err == nil:
				progressed = true
				w.finishLocked(q, etags[i])
			case errors.Is(err, errScanned):
				// The folder is looked at before the next batch, which says whether this write goes on.
				w.kickNow()
			case isCanceled(err) || w.ctx.Err() != nil:
				retried = true
			case api.Retryable(err) || api.StatusOf(err) == http.StatusUnauthorized || api.Redirected(err):
				retried = true
				w.lastErr = err
				w.authHeld = api.StatusOf(err) == http.StatusUnauthorized || api.Redirected(err)
				wait = queueWait(wait, err)
			default:
				w.failLocked(q, err)
			}
		}
		if retried && w.RulesUnread != nil {
			w.RulesUnread()
		}
		if !retried {
			w.lastErr, w.folderHeld = nil, nil
			w.authHeld = false
			backoff = time.Second
		}
		w.saveStateLocked()
		w.cond.Broadcast()
		w.mu.Unlock()
		w.flushDeferred(w.ctx)
		if retried {
			if progressed {
				// A success in the batch shows the server is up and only these operations were refused, so the batch is
				// not a failure.
				backoff = time.Second
			}
			wait = api.Spread(max(wait, backoff))
			if backoff *= 2; backoff > 30*time.Second {
				backoff = 30 * time.Second
			}
			select {
			case <-w.ctx.Done():
				return
			case <-w.kick:
			case <-time.After(wait):
			}
		}
	}
}

func (w *Workspace) removeQueuedLocked(q *qop) {
	for i, x := range w.queue {
		if x == q {
			w.queue = append(w.queue[:i:i], w.queue[i+1:]...)
			return
		}
	}
}

func (w *Workspace) finishLocked(q *qop, etag string) {
	w.landed++
	if err := w.j.Ack(q.Seq); err != nil {
		logx.Printf("writing the journal failed: %v", err)
	} else {
		os.Remove(w.progressPath(q.Op))
	}
	w.removeQueuedLocked(q)
	if q.SHA256 != "" {
		w.store.Unpin(q.SHA256)
	}
	if isRules(q.Path) && w.RulesUnread != nil {
		w.RulesUnread()
	}
	// What the tree has at the path was written after a deletion that still waits, so the server will not have it.
	deleted := slices.ContainsFunc(w.queue, func(d *qop) bool {
		return d.Kind == journal.OpDelete && pathkey.Within(q.Path, d.Path)
	})
	switch q.Kind {
	case journal.OpPut:
		w.store.MapETag(etag, q.SHA256)
		rec := w.state.Own[q.Path]
		if rec == nil {
			rec = &ownRecord{}
			w.state.Own[q.Path] = rec
		}
		rec.add(unquote(etag), q.SHA256)
		rec.Seq = q.Seq
		rec.Confirmed = false
		if n := w.lookupLocked(q.Path); n != nil && n.Kind == KindFile && !deleted {
			n.Remote = true
			if n.SHA == q.SHA256 {
				n.ETag = etag
			}
		}
	case journal.OpDelete:
		w.clearOwnLocked(q.Path)
	case journal.OpRename:
		w.clearOwnLocked(q.Path)
		w.clearOwnLocked(q.To)
		w.ownMoves = append(w.ownMoves, ownMove{path: q.To, at: time.Now()})
		if n := w.lookupLocked(q.To); n != nil {
			w.arrivedLocked(n, q.To)
		}
	default:
		if q.Kind == journal.OpMkdir || q.Kind == journal.OpSymlink {
			w.state.Own[q.Path] = &ownRecord{Seq: q.Seq, At: time.Now().Unix()}
		}
		if n := w.lookupLocked(q.Path); n != nil && !deleted {
			n.Remote = true
		}
	}
}

func (w *Workspace) clearOwnLocked(p string) {
	for k := range w.state.Own {
		if pathkey.Within(k, p) {
			delete(w.state.Own, k)
		}
	}
}

func (w *Workspace) failLocked(q *qop, err error) {
	logx.Printf("the server did not take %s %s: %v", q.Kind, q.Path, err)
	if e := w.j.Fail(q.Op, logx.Redact(err.Error())); e != nil {
		logx.Printf("writing the journal failed: %v", e)
	} else {
		// sync sends a refused file again as a new operation, with an upload of its own.
		os.Remove(w.progressPath(q.Op))
	}
	w.removeQueuedLocked(q)
	w.failed++
	w.refused = true
}

func unquote(e string) string {
	if len(e) >= 2 && e[0] == '"' && e[len(e)-1] == '"' {
		return e[1 : len(e)-1]
	}
	return e
}

func (w *Workspace) idem(op *journal.Op, suffix string) string {
	return fmt.Sprintf("mb-%s-%d%s", w.cfg.Meta.Instance, op.Seq, suffix)
}

func (w *Workspace) execute(ctx context.Context, op *journal.Op) (string, error) {
	switch op.Kind {
	case journal.OpPut:
		return w.putFile(ctx, op)
	case journal.OpDelete:
		err := w.api.TreeOps(ctx, w.space, w.brch,
			[]api.TreeOp{{Op: "delete", Path: op.Path, Recursive: op.Recursive}}, w.idem(op, ""))
		if api.StatusOf(err) == http.StatusNotFound {
			return "", nil
		}
		return "", err
	case journal.OpMkdir:
		return "", w.api.TreeOps(ctx, w.space, w.brch, []api.TreeOp{{Op: "mkdir", Path: op.Path}}, w.idem(op, ""))
	case journal.OpSymlink:
		return "", w.api.TreeOps(ctx, w.space, w.brch,
			[]api.TreeOp{{Op: "symlink", Path: op.Path, Target: op.Target}}, w.idem(op, ""))
	case journal.OpChmod:
		return "", w.api.TreeOps(ctx, w.space, w.brch,
			[]api.TreeOp{{Op: "chmod", Path: op.Path, Mode: modeString(op.Mode)}}, w.idem(op, ""))
	case journal.OpRename:
		return "", w.rename(ctx, op)
	}
	return "", fmt.Errorf("unknown operation %s", op.Kind)
}

func (w *Workspace) rename(ctx context.Context, op *journal.Op) error {
	move := api.TreeOp{Op: "move", From: op.Path, To: op.To}
	err := w.api.TreeOps(ctx, w.space, w.brch, []api.TreeOp{move}, w.idem(op, "-m"))
	switch {
	case err == nil:
		return nil
	case api.CodeOf(err) == "path_conflict":
		// The target exists: last writer wins. Delete and move go in one request and are atomic.
		del := api.TreeOp{Op: "delete", Path: op.To}
		err = w.api.TreeOps(ctx, w.space, w.brch, []api.TreeOp{del, move}, w.idem(op, "-dm"))
		if api.StatusOf(err) == http.StatusNotFound {
			return w.api.TreeOps(ctx, w.space, w.brch, []api.TreeOp{move}, w.idem(op, "-m2"))
		}
		return err
	case api.StatusOf(err) == http.StatusNotFound:
		// The source is gone: either an earlier attempt succeeded and its receipt was lost, or another machine deleted
		// it.
		if _, e := w.api.StatTree(ctx, w.space, w.brch, op.To); e == nil {
			return nil
		}
		w.mu.Lock()
		n := w.lookupLocked(op.To)
		var sha string
		var mode uint32
		var size int64
		if n != nil && n.Kind == KindFile && w.store.Has(n.SHA) {
			sha, mode, size = n.SHA, n.Mode, n.Size
		}
		w.mu.Unlock()
		if sha == "" {
			return err
		}
		put := *op
		put.Kind, put.Path, put.To, put.SHA256, put.Mode, put.Size = journal.OpPut, op.To, "", sha, mode, size
		_, e := w.putFile(ctx, &put)
		return e
	}
	return err
}

func mediaType(p string, head []byte) string {
	if t := mime.TypeByExtension(path.Ext(p)); t != "" {
		return t
	}
	return http.DetectContentType(head)
}

func (w *Workspace) putFile(ctx context.Context, op *journal.Op) (string, error) {
	f, err := os.Open(w.store.ObjectPath(op.SHA256))
	if err != nil {
		return "", fmt.Errorf("read content to upload: %w", err)
	}
	defer f.Close()
	head := make([]byte, 512)
	n, _ := f.ReadAt(head, 0)
	mt := mediaType(op.Path, head[:n])
	if op.Size > PutLimit {
		return w.multipart(ctx, op, f, mt)
	}
	return w.api.PutFile(ctx, w.space, w.brch, op.Path, f, op.Size, api.PutOptions{
		Mode: modeString(op.Mode), MediaType: mt, Idem: w.idem(op, ""), OccurredAt: op.OccurredAt,
	})
}

// partsPerSign is how many part URLs are requested at a time. They last five minutes and the parts are sent one by one.
const partsPerSign = 4

// uploadProgress is persisted so that parts the server already received are not sent again after a kill.
type uploadProgress struct {
	ID    string         `json:"id"`
	Parts map[int]string `json:"parts"`
	Size  int64          `json:"part_size"`
	// Completing is set before the first completion: from then on the file may be written.
	Completing bool `json:"completing,omitempty"`
	// Restarts counts the sessions given up. It is part of the idempotency key: the same key returns the same session.
	Restarts int `json:"restarts,omitempty"`
}

func (w *Workspace) progressPath(op *journal.Op) string {
	return filepath.Join(w.journalDir(), fmt.Sprintf("upload-%d.json", op.Seq))
}

func (w *Workspace) multipart(ctx context.Context, op *journal.Op, f *os.File, mt string) (string, error) {
	pp := w.progressPath(op)
	var pr uploadProgress
	if b, err := os.ReadFile(pp); err == nil {
		_ = json.Unmarshal(b, &pr)
	}
	saved := pr.ID != ""
	etag, err := w.sendUpload(ctx, op, f, mt, &pr)
	if pr.ended(err) && (saved || pr.ID == "") {
		// The session ended while the file waited here. One that ends during its first upload is not started again.
		pr = uploadProgress{Restarts: pr.Restarts + 1}
		if err := pr.save(pp); err != nil {
			return "", err
		}
		etag, err = w.sendUpload(ctx, op, f, mt, &pr)
	}
	// finishLocked removes the progress. Until then the operation can be repeated, and has to find the same upload.
	return etag, err
}

// ended reports whether err says that the upload session is over and wrote no file. A new session writes the file again,
// over any later change to it, so an answer that leaves open whether the upload was completed is not enough.
func (pr *uploadProgress) ended(err error) bool {
	code := api.CodeOf(err)
	switch {
	case code == "upload_expired":
		return true
	case pr.ID == "":
		// `conflict`: the key belongs to an upload that is completed or aborted, and the answer does not name it.
		return false
	case code == "upload_not_open":
		// After Completing only an aborted upload answers this: a completed one answers a completion with its file.
		return true
	}
	return !pr.Completing && (code == "upload_conflict" || api.StatusOf(err) == http.StatusNotFound)
}

func (pr *uploadProgress) save(path string) error {
	b, _ := json.Marshal(pr)
	return atomicWrite(path, b)
}

// sendUpload sends the parts that pr does not have yet and completes the upload. It creates the session if there is
// none.
func (w *Workspace) sendUpload(ctx context.Context, op *journal.Op, f *os.File, mt string, pr *uploadProgress) (string, error) {
	sum, err := hex.DecodeString(op.SHA256)
	if err != nil || len(sum) != sha256.Size {
		return "", errors.New("bad sha256")
	}
	if pr.ID == "" {
		suffix := ""
		if pr.Restarts > 0 {
			suffix = fmt.Sprintf("-u%d", pr.Restarts)
		}
		up, err := w.api.CreateUpload(ctx, w.space, w.brch, op.Path, op.Size, mt,
			base64.StdEncoding.EncodeToString(sum), modeString(op.Mode), w.idem(op, suffix))
		if err != nil {
			return "", err
		}
		pr.ID, pr.Size = up.ID, up.PartSize
		if err := pr.save(w.progressPath(op)); err != nil {
			return "", err
		}
	}
	if pr.Parts == nil {
		pr.Parts = map[int]string{}
	}
	if pr.Size <= 0 {
		return "", errors.New("the server returned no part size")
	}
	total := int((op.Size + pr.Size - 1) / pr.Size)
	var todo []int
	for i := 1; i <= total; i++ {
		if pr.Parts[i] == "" {
			todo = append(todo, i)
		}
	}
	for len(todo) > 0 {
		if w.Stale != nil && w.Stale([]*journal.Op{op}) {
			return "", errScanned
		}
		n := min(len(todo), partsPerSign)
		tg, err := w.signParts(ctx, pr, todo[:n])
		if err != nil {
			return "", err
		}
		for _, t := range tg.Data {
			if err := w.sendPart(ctx, op, f, pr, t.PartNumber, t.URL, tg.RequiredHeaders); err != nil {
				return "", err
			}
		}
		for _, i := range todo[:n] {
			if pr.Parts[i] == "" {
				return "", &api.Error{Code: "upload_incomplete", Message: fmt.Sprintf("the server gave no URL or no ETag for part %d", i)}
			}
		}
		todo = todo[n:]
	}
	parts := make([]api.CompletedPart, 0, total)
	for i := 1; i <= total; i++ {
		parts = append(parts, api.CompletedPart{PartNumber: i, ETag: pr.Parts[i]})
	}
	// Looked at before Completing is saved: an upload that is held back here has written nothing.
	if w.Stale != nil && w.Stale([]*journal.Op{op}) {
		return "", errScanned
	}
	// When the answer is lost, only the completion is repeated, and a completed upload answers it with the same file.
	pr.Completing = true
	if err := pr.save(w.progressPath(op)); err != nil {
		return "", err
	}
	return w.api.CompleteUpload(ctx, pr.ID, parts, op.OccurredAt)
}

// signParts requests URLs for parts. A part the server already has gets none, only its ETag: the answer to it was lost.
func (w *Workspace) signParts(ctx context.Context, pr *uploadProgress, parts []int) (*api.UploadTargets, error) {
	tg, err := w.api.UploadParts(ctx, pr.ID, parts)
	if err != nil {
		return nil, err
	}
	for _, r := range tg.Received {
		pr.Parts[r.PartNumber] = r.ETag
	}
	return tg, nil
}

// sendPart uploads part n and saves the progress. When the URL has expired, the part is signed again, once.
func (w *Workspace) sendPart(ctx context.Context, op *journal.Op, f *os.File, pr *uploadProgress, n int, url string, headers map[string]string) error {
	off := int64(n-1) * pr.Size
	size := min(pr.Size, op.Size-off)
	etag, err := w.api.PutPart(ctx, url, headers, io.NewSectionReader(f, off, size), size)
	if api.StatusOf(err) == http.StatusForbidden {
		tg, serr := w.signParts(ctx, pr, []int{n})
		if serr != nil {
			return serr
		}
		if len(tg.Data) == 0 {
			return nil
		}
		etag, err = w.api.PutPart(ctx, tg.Data[0].URL, tg.RequiredHeaders, io.NewSectionReader(f, off, size), size)
	}
	if err != nil {
		return err
	}
	pr.Parts[n] = etag
	return pr.save(w.progressPath(op))
}

// queueWait is the least time the upload queue and the change feed wait after err: the longer of wait and the server's
// Retry-After. A Retry-After above api.MaxRetryAfter is capped, so they ask again rather than waiting until they are
// kicked. The caller adds a random part.
func queueWait(wait time.Duration, err error) time.Duration {
	return max(wait, min(api.RetryAfterOf(err), api.MaxRetryAfter))
}
