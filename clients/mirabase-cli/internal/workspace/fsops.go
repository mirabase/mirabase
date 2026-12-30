package workspace

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/logx"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
)

// Ignored content never enters the branch and is stored locally; its inode numbers are kept apart from remote nodes'.
const localInoBit = uint64(1) << 62

// Attr is the attributes of a path.
type Attr struct {
	Ino    uint64
	Kind   Kind
	Size   int64
	Mode   uint32
	MTime  time.Time
	Target string
}

func attrOf(n *Node) Attr {
	return Attr{Ino: n.Ino, Kind: n.Kind, Size: n.Size, Mode: n.Mode, MTime: n.MTime, Target: n.Target}
}

func attrOfInfo(fi os.FileInfo) Attr {
	a := Attr{Size: fi.Size(), MTime: fi.ModTime(), Mode: uint32(fi.Mode().Perm())}
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		a.Ino = uint64(st.Ino) | localInoBit
	}
	switch {
	case fi.IsDir():
		a.Kind = KindDir
	case fi.Mode()&os.ModeSymlink != 0:
		a.Kind = KindSymlink
	}
	return a
}

// isLocal reports whether a path is stored locally rather than in the branch. .mirabase belongs to the server and is
// not subject to ignore rules.
func (w *Workspace) isLocal(p string) bool {
	if !w.cfg.LocalIgnored || p == "/" || w.isSystem(p) {
		return false
	}
	return w.ig.Load().Match(p, false, false)
}

func (w *Workspace) isSystem(p string) bool { return isReserved(p) }

// localPath returns where the local store keeps p. The store can hold a link under a name that was left out once and is a
// directory of the branch now. What is below the link is not in this mount, so the path returned then does not exist.
func (w *Workspace) localPath(p string) string {
	if w.localLink(p) {
		return filepath.Join(w.localFS+".none", filepath.FromSlash(p))
	}
	return filepath.Join(w.localFS, filepath.FromSlash(p))
}

// localLink reports whether a parent of p is a link in the local store.
func (w *Workspace) localLink(p string) bool {
	for i := 1; i < len(p); i++ {
		if p[i] != '/' {
			continue
		}
		fi, err := os.Lstat(filepath.Join(w.localFS, filepath.FromSlash(p[:i])))
		if err != nil {
			return false
		}
		if fi.Mode()&os.ModeSymlink != 0 {
			return true
		}
	}
	return false
}

func (w *Workspace) writable(p string) error {
	if w.cfg.ReadOnly || w.isSystem(p) {
		return syscall.EROFS
	}
	if pathkey.Validate(p) != nil {
		return syscall.EINVAL
	}
	return nil
}

// Stat returns the attributes of p.
func (w *Workspace) Stat(ctx context.Context, p string) (Attr, error) {
	if w.isLocal(p) {
		fi, err := os.Lstat(w.localPath(p))
		if err != nil {
			return Attr{}, errnoOf(err)
		}
		return attrOfInfo(fi), nil
	}
	w.mu.Lock()
	n := w.lookupLocked(p)
	if n == nil {
		w.mu.Unlock()
		// A path another machine has just drained: an open goes through lookup first, so skipping this catch-up would
		// break close-to-open.
		w.revalidate(ctx)
		w.mu.Lock()
		if n = w.lookupLocked(p); n == nil {
			w.mu.Unlock()
			return Attr{}, syscall.ENOENT
		}
	}
	stale := n.metaStale
	a := attrOf(n)
	w.mu.Unlock()
	if stale {
		if err := w.fillMeta(ctx, n, p); err != nil {
			return a, err
		}
		w.mu.Lock()
		a = attrOf(n)
		w.mu.Unlock()
	}
	return a, nil
}

// fillMeta fetches with HEAD the metadata that the tree listing did not include.
func (w *Workspace) fillMeta(ctx context.Context, n *Node, p string) error {
	m, err := w.api.HeadFile(ctx, w.space, w.brch, p)
	if err != nil {
		return syscall.EIO
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	// A write or a newer listing may have overtaken the request.
	if !n.metaStale || n.dirty {
		return nil
	}
	if w.lookupLocked(p) != n {
		return syscall.ENOENT
	}
	n.ETag, n.Size, n.metaStale = m.ETag, m.Size, false
	if !m.LastModified.IsZero() {
		n.MTime = m.LastModified
	}
	return nil
}

func errnoOf(err error) error {
	var e syscall.Errno
	if errors.As(err, &e) {
		return e
	}
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return syscall.ENOENT
	case errors.Is(err, fs.ErrExist):
		return syscall.EEXIST
	case errors.Is(err, fs.ErrPermission):
		return syscall.EACCES
	}
	return syscall.EIO
}

// ReadDir lists a directory, merging branch content with locally stored ignored content.
func (w *Workspace) ReadDir(p string) ([]DirEnt, error) {
	var out []DirEnt
	seen := map[string]bool{}
	if !w.isLocal(p) {
		w.mu.Lock()
		n := w.lookupLocked(p)
		if n == nil && !w.localExists(p) {
			w.mu.Unlock()
			return nil, syscall.ENOENT
		}
		if n != nil {
			if n.Kind != KindDir {
				w.mu.Unlock()
				return nil, syscall.ENOTDIR
			}
			for _, k := range n.kids {
				out = append(out, DirEnt{Name: k.name, Kind: k.Kind, Ino: k.Ino})
				seen[k.name] = true
			}
		}
		w.mu.Unlock()
	}
	ents, err := os.ReadDir(w.localPath(p))
	if err == nil {
		for _, e := range ents {
			if seen[e.Name()] {
				continue
			}
			child := pathkey.Join(p, e.Name())
			if !w.isLocal(child) {
				// Parent directories of ignored content also exist locally; only what is actually ignored is listed.
				continue
			}
			fi, err := e.Info()
			if err != nil {
				continue
			}
			a := attrOfInfo(fi)
			out = append(out, DirEnt{Name: e.Name(), Kind: a.Kind, Ino: a.Ino})
		}
	}
	sortEnts(out)
	return out, nil
}

func (w *Workspace) localExists(p string) bool {
	_, err := os.Lstat(w.localPath(p))
	return err == nil
}

func (w *Workspace) localParent(p string) error {
	if w.localLink(p) {
		return syscall.ENOTDIR
	}
	return os.MkdirAll(filepath.Dir(w.localPath(p)), 0o700)
}

func (w *Workspace) dirLocked(p string) (*Node, error) {
	n := w.lookupLocked(p)
	if n == nil {
		return nil, syscall.ENOENT
	}
	if n.Kind != KindDir {
		return nil, syscall.ENOTDIR
	}
	return n, nil
}

// Mkdir creates a directory.
func (w *Workspace) Mkdir(p string) error {
	if err := w.writable(p); err != nil {
		return err
	}
	if w.isLocal(p) {
		if err := w.localParent(p); err != nil {
			return errnoOf(err)
		}
		return errnoOf2(os.Mkdir(w.localPath(p), 0o755))
	}
	dir, _ := pathkey.Split(p)
	w.mu.Lock()
	defer w.mu.Unlock()
	if _, err := w.dirLocked(dir); err != nil {
		return err
	}
	if w.lookupLocked(p) != nil {
		return syscall.EEXIST
	}
	return w.enqueueLocked(&journal.Op{Kind: journal.OpMkdir, Path: p, Created: true})
}

func errnoOf2(err error) error {
	if err == nil {
		return nil
	}
	return errnoOf(err)
}

// Rmdir removes an empty directory.
func (w *Workspace) Rmdir(p string) error {
	if err := w.writable(p); err != nil {
		return err
	}
	if w.isLocal(p) {
		return errnoOf2(syscall.Rmdir(w.localPath(p)))
	}
	if ents, err := os.ReadDir(w.localPath(p)); err == nil && len(ents) > 0 {
		return syscall.ENOTEMPTY
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	n, err := w.dirLocked(p)
	if err != nil {
		return err
	}
	if len(n.kids) > 0 {
		return syscall.ENOTEMPTY
	}
	os.Remove(w.localPath(p))
	return w.deleteNodeLocked(n, p)
}

func (w *Workspace) deleteNodeLocked(n *Node, p string) error {
	if !n.Remote && !w.pendingLocked(p) {
		// Never reached the server or the queue: a new file deleted while still being written.
		w.removeLocked(n)
		return nil
	}
	return w.enqueueLocked(&journal.Op{Kind: journal.OpDelete, Path: p})
}

// Unlink removes a file or symlink.
func (w *Workspace) Unlink(p string) error {
	err := w.unlink(p)
	if err == nil {
		w.rulesMoved(w.ctx, p)
	}
	return err
}

func (w *Workspace) unlink(p string) error {
	if err := w.writable(p); err != nil {
		return err
	}
	if w.isLocal(p) {
		return errnoOf2(os.Remove(w.localPath(p)))
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	n := w.lookupLocked(p)
	if n == nil {
		return syscall.ENOENT
	}
	if n.Kind == KindDir {
		return syscall.EISDIR
	}
	return w.deleteNodeLocked(n, p)
}

// Symlink creates a symlink.
func (w *Workspace) Symlink(target, p string) error {
	if err := w.writable(p); err != nil {
		return err
	}
	if w.isLocal(p) {
		if err := w.localParent(p); err != nil {
			return errnoOf(err)
		}
		return errnoOf2(os.Symlink(target, w.localPath(p)))
	}
	dir, _ := pathkey.Split(p)
	w.mu.Lock()
	defer w.mu.Unlock()
	if _, err := w.dirLocked(dir); err != nil {
		return err
	}
	if w.lookupLocked(p) != nil {
		return syscall.EEXIST
	}
	return w.enqueueLocked(&journal.Op{Kind: journal.OpSymlink, Path: p, Target: target, Created: true})
}

// Readlink returns a symlink's target.
func (w *Workspace) Readlink(p string) (string, error) {
	if w.isLocal(p) {
		s, err := os.Readlink(w.localPath(p))
		return s, errnoOf2(err)
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	n := w.lookupLocked(p)
	if n == nil {
		return "", syscall.ENOENT
	}
	if n.Kind != KindSymlink {
		return "", syscall.EINVAL
	}
	return n.Target, nil
}

// Chmod stores only the executable bit.
func (w *Workspace) Chmod(p string, mode uint32) error {
	if w.cfg.ReadOnly || w.isSystem(p) {
		return syscall.EROFS
	}
	if w.isLocal(p) {
		return errnoOf2(os.Chmod(w.localPath(p), os.FileMode(mode&0o7777)))
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	n := w.lookupLocked(p)
	if n == nil {
		return syscall.ENOENT
	}
	if n.Kind != KindFile {
		return nil
	}
	m := normMode(mode)
	if m == n.Mode {
		return nil
	}
	if n.dirty && !n.Remote && !w.pendingLocked(p) {
		n.Mode = m
		return nil
	}
	return w.enqueueLocked(&journal.Op{Kind: journal.OpChmod, Path: p, Mode: m})
}

// Utimes changes only what is shown locally; modification time is not branch data.
func (w *Workspace) Utimes(p string, mtime time.Time) error {
	if w.isLocal(p) {
		return errnoOf2(os.Chtimes(w.localPath(p), mtime, mtime))
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if n := w.lookupLocked(p); n != nil {
		n.MTime = mtime
		return nil
	}
	return syscall.ENOENT
}

// Truncate truncates a file that is not open.
func (w *Workspace) Truncate(ctx context.Context, p string, size int64) error {
	if w.isLocal(p) {
		if w.cfg.ReadOnly {
			return syscall.EROFS
		}
		return errnoOf2(os.Truncate(w.localPath(p), size))
	}
	f, err := w.Open(ctx, p, os.O_WRONLY)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := f.Truncate(ctx, size); err != nil {
		return err
	}
	return f.Flush()
}

// Rename renames or moves a path. Replacement follows rename(2).
func (w *Workspace) Rename(ctx context.Context, from, to string, noReplace bool) error {
	err := w.move(ctx, from, to, noReplace)
	if err == nil {
		// Many programs save a file by moving a new one over it.
		w.rulesMoved(ctx, from, to)
	}
	return err
}

func (w *Workspace) move(ctx context.Context, from, to string, noReplace bool) error {
	if err := w.writable(from); err != nil {
		return err
	}
	if err := w.writable(to); err != nil {
		return err
	}
	fl, tl := w.isLocal(from), w.isLocal(to)
	switch {
	case fl && tl:
		if noReplace && w.localExists(to) {
			return syscall.EEXIST
		}
		if err := w.localParent(to); err != nil {
			return errnoOf(err)
		}
		// os.Rename refuses to replace an empty folder.
		return errnoOf2(syscall.Rename(w.localPath(from), w.localPath(to)))
	case fl:
		return w.renameLocalToBranch(ctx, from, to, noReplace)
	case tl:
		return w.renameBranchToLocal(ctx, from, to, noReplace)
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	n := w.lookupLocked(from)
	if n == nil {
		return syscall.ENOENT
	}
	toDir, _ := pathkey.Split(to)
	if _, err := w.dirLocked(toDir); err != nil {
		return err
	}
	if from == to {
		return nil
	}
	if n.Kind == KindDir && pathkey.Within(to, from) {
		return syscall.EINVAL
	}
	t := w.lookupLocked(to)
	if t == n {
		t = nil // case-only rename
	}
	if t != nil {
		if noReplace {
			return syscall.EEXIST
		}
		switch {
		case t.Kind == KindDir && n.Kind != KindDir:
			return syscall.EISDIR
		case t.Kind != KindDir && n.Kind == KindDir:
			return syscall.ENOTDIR
		case t.Kind == KindDir && (len(t.kids) > 0 || w.keeps(to)):
			return syscall.ENOTEMPTY
		}
	}
	if n.Kind == KindDir && w.crosses(n, from, to) {
		return syscall.EXDEV
	}
	// A new file still open and not yet closed exists neither on the server nor in the queue: the rename changes memory
	// only, and close writes to the new path.
	if n.Kind == KindFile && !n.Remote && !w.pendingLocked(from) {
		if t != nil {
			if t.Remote || w.pendingLocked(to) {
				if err := w.enqueueLocked(&journal.Op{Kind: journal.OpDelete, Path: to}); err != nil {
					return err
				}
			} else {
				w.removeLocked(t)
			}
		}
		parent := w.lookupLocked(toDir)
		_, name := pathkey.Split(to)
		detach(n)
		attach(parent, n, name)
		return nil
	}
	undo := func() {}
	if n.Kind == KindDir && w.cfg.LocalIgnored {
		var err error
		if undo, err = w.moveKept(from, to); err != nil {
			return err
		}
	}
	op := &journal.Op{Kind: journal.OpRename, Path: from, To: to, Replace: t != nil}
	if err := w.enqueueLocked(op); err != nil {
		undo()
		return err
	}
	return nil
}

// replaceable returns the error with which rename(2) refuses to put a path, a folder or not, in the place of to.
func (w *Workspace) replaceable(to string, isDir, noReplace bool) error {
	var kind Kind
	kids := 0
	if w.isLocal(to) {
		fi, err := os.Lstat(w.localPath(to))
		if err != nil {
			return nil
		}
		kind = attrOfInfo(fi).Kind
	} else {
		w.mu.Lock()
		n := w.lookupLocked(to)
		if n != nil {
			kind, kids = n.Kind, len(n.kids)
		}
		w.mu.Unlock()
		if n == nil {
			return nil
		}
	}
	switch {
	case noReplace:
		return syscall.EEXIST
	case kind == KindDir && !isDir:
		return syscall.EISDIR
	case kind != KindDir && isDir:
		return syscall.ENOTDIR
	case kind == KindDir && (kids > 0 || w.keeps(to)):
		return syscall.ENOTEMPTY
	}
	return nil
}

// keeps reports whether the folder p holds something that is left out.
func (w *Workspace) keeps(p string) bool {
	if w.localLink(p + "/") {
		return false
	}
	ents, err := os.ReadDir(w.localPath(p))
	if err != nil {
		return !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, syscall.ENOTDIR)
	}
	return slices.ContainsFunc(ents, func(e fs.DirEntry) bool { return w.isLocal(pathkey.Join(p, e.Name())) })
}

// crosses reports whether something in the folder n of the branch is left out under only one of the names from and to, as
// with a rule for one folder. It would then have to leave the branch or to enter it. For EXDEV, mv copies each file and
// deletes the old one, so that each goes to where its new name belongs.
func (w *Workspace) crosses(n *Node, from, to string) bool {
	if !w.cfg.LocalIgnored {
		return false
	}
	var walk func(n *Node, from, to string) bool
	walk = func(n *Node, from, to string) bool {
		for _, k := range n.kids {
			a, b := pathkey.Join(from, k.name), pathkey.Join(to, k.name)
			if w.isLocal(a) {
				continue // Left over on the server. What the mount has there is in the local store.
			}
			if w.isLocal(b) || walk(k, a, b) {
				return true
			}
		}
		return false
	}
	if walk(n, from, to) {
		return true
	}
	var kept func(from, to string) bool
	kept = func(from, to string) bool {
		if w.localLink(from + "/") {
			return false
		}
		ents, _ := os.ReadDir(w.localPath(from))
		for _, e := range ents {
			a, b := pathkey.Join(from, e.Name()), pathkey.Join(to, e.Name())
			if w.isLocal(a) && !w.isLocal(b) || !w.isLocal(a) && e.IsDir() && kept(a, b) {
				return true
			}
		}
		return false
	}
	return kept(from, to)
}

// moveKept moves what the local store keeps below the folder from to the same place below to. It overwrites nothing: when
// something left out is there under both names, it puts everything back and returns ENOTEMPTY. undo puts everything back.
func (w *Workspace) moveKept(from, to string) (undo func(), err error) {
	var moved [][2]string
	undo = func() {
		for _, m := range slices.Backward(moved) {
			err := os.MkdirAll(filepath.Dir(m[0]), 0o700)
			if err == nil {
				err = syscall.Rename(m[1], m[0])
			}
			if err != nil {
				logx.Printf("%s could not be moved back to %s: %v", m[1], m[0], err)
			}
		}
	}
	var walk func(from, to string) error
	walk = func(from, to string) error {
		src, dst := w.localPath(from), w.localPath(to)
		a, err := os.Lstat(src)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return nil
			}
			return err
		}
		b, err := os.Lstat(dst)
		if errors.Is(err, fs.ErrNotExist) || err == nil && os.SameFile(a, b) {
			if err := syscall.Rename(src, dst); err != nil {
				return err
			}
			moved = append(moved, [2]string{src, dst})
			return nil
		}
		if err != nil {
			return err
		}
		if w.isLocal(from) {
			return syscall.ENOTEMPTY
		}
		if !a.IsDir() || !b.IsDir() {
			return nil // The rules leave it out no longer, so the mount did not show it.
		}
		ents, err := os.ReadDir(src)
		if err != nil {
			return err
		}
		for _, e := range ents {
			if err := walk(pathkey.Join(from, e.Name()), pathkey.Join(to, e.Name())); err != nil {
				return err
			}
		}
		os.Remove(src) // Only when it is empty.
		return nil
	}
	if !w.localExists(from) {
		return undo, nil
	}
	if err = w.localParent(to); err == nil {
		err = walk(from, to)
	}
	if err != nil {
		undo()
		return func() {}, errnoOf(err)
	}
	return undo, nil
}

// renameLocalToBranch moves an ignored path to a regular one: the content enters the branch. The old path goes only when
// everything is under the new one.
func (w *Workspace) renameLocalToBranch(ctx context.Context, from, to string, noReplace bool) error {
	root := w.localPath(from)
	fi, err := os.Lstat(root)
	if err != nil {
		return errnoOf(err)
	}
	if err := w.replaceable(to, fi.IsDir(), noReplace); err != nil {
		return err
	}
	type item struct {
		src, dst string
		d        fs.DirEntry
	}
	var enter, stay []item
	taken := map[string]string{}
	err = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		it := item{p, to, d}
		if rel, _ := filepath.Rel(root, p); rel != "." {
			it.dst = to + "/" + filepath.ToSlash(rel)
		}
		if !w.isLocal(it.dst) {
			k := pathkey.Key(it.dst)
			if other, ok := taken[k]; ok {
				logx.Printf("%s cannot be moved to %s: the server treats %s and %s as the same name; rename one of them",
					pathkey.Display(from), pathkey.Display(to), pathkey.Display(other), pathkey.Display(it.dst))
				return syscall.EEXIST
			}
			taken[k] = it.dst
			enter = append(enter, it)
			return nil
		}
		// Left out under the new name as well.
		if w.localExists(it.dst) {
			return syscall.ENOTEMPTY
		}
		stay = append(stay, it)
		if d.IsDir() {
			return fs.SkipDir
		}
		return nil
	})
	if err != nil {
		return errnoOf(err)
	}
	_, existed := w.Info(to)
	moved := 0
	err = func() error {
		for _, it := range enter {
			if err := w.enterBranch(it.src, it.dst, it.d); err != nil {
				return err
			}
		}
		for _, it := range stay {
			if err := w.localParent(it.dst); err != nil {
				return err
			}
			if err := syscall.Rename(it.src, w.localPath(it.dst)); err != nil {
				return err
			}
			moved++
		}
		return nil
	}()
	if err == nil {
		return errnoOf2(os.RemoveAll(root))
	}
	for _, it := range slices.Backward(stay[:moved]) {
		if err := syscall.Rename(w.localPath(it.dst), it.src); err != nil {
			logx.Printf("%s could not be moved back to %s: %v", it.dst, from, err)
		}
	}
	// A folder that was there was empty, and stays.
	for _, it := range enter {
		if fi.IsDir() && (it.dst != to || !existed) {
			if err := w.RemovePath(it.dst); err != nil {
				logx.Printf("%s could not be removed again: %v", it.dst, err)
			}
		}
	}
	return errnoOf(err)
}

// enterBranch puts a copy of src, a path of the local store, at dst in the branch.
func (w *Workspace) enterBranch(src, dst string, d fs.DirEntry) error {
	switch {
	case d.IsDir():
		err := w.Mkdir(dst)
		if errors.Is(err, syscall.EEXIST) {
			return nil
		}
		return err
	case d.Type()&os.ModeSymlink != 0:
		t, err := os.Readlink(src)
		if err != nil {
			return err
		}
		w.Unlink(dst)
		return w.Symlink(t, dst)
	}
	f, err := os.Open(src)
	if err != nil {
		return err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return err
	}
	_, err = w.PutFromFile(dst, f, uint32(fi.Mode().Perm()))
	return err
}

// renameBranchToLocal moves a regular path to an ignored one: the content leaves the branch.
func (w *Workspace) renameBranchToLocal(ctx context.Context, from, to string, noReplace bool) error {
	w.mu.Lock()
	root := w.lookupLocked(from)
	w.mu.Unlock()
	if root == nil {
		return syscall.ENOENT
	}
	if pathkey.Within(to, from) {
		return syscall.EINVAL
	}
	if err := w.replaceable(to, root.Kind == KindDir, noReplace); err != nil {
		return err
	}
	// Built in a directory of its own and then renamed into place, so that a link at the new path is not written through.
	tmp, err := os.MkdirTemp(w.cfg.StateDir, "move-*")
	if err != nil {
		return errnoOf(err)
	}
	defer os.RemoveAll(tmp)
	moved := filepath.Join(tmp, "moved")
	type item struct {
		n   *Node
		dst string
	}
	var items []item
	var walk func(n *Node, p, dst string)
	walk = func(n *Node, p, dst string) {
		if n != root && w.isLocal(p) && w.localExists(p) {
			return // The mount shows what the local store has there.
		}
		items = append(items, item{n, dst})
		for _, k := range n.kids {
			walk(k, pathkey.Join(p, k.name), dst+"/"+k.name)
		}
	}
	w.mu.Lock()
	walk(root, from, moved)
	w.mu.Unlock()
	for _, it := range items {
		switch it.n.Kind {
		case KindDir:
			if err := os.Mkdir(it.dst, 0o755); err != nil {
				return errnoOf(err)
			}
		case KindSymlink:
			if err := os.Symlink(it.n.Target, it.dst); err != nil {
				return errnoOf(err)
			}
		default:
			if err := w.exportNode(ctx, it.n, it.dst); err != nil {
				return err
			}
		}
	}
	if err := w.localParent(to); err != nil {
		return errnoOf(err)
	}
	// What the new path replaces comes back when the rest fails.
	dst, old := w.localPath(to), filepath.Join(tmp, "old")
	replaced, err := os.Lstat(dst)
	if err == nil && replaced.Mode().IsRegular() {
		os.Link(dst, old)
	}
	if err := syscall.Rename(moved, dst); err != nil {
		return err
	}
	undo := func() {
		if syscall.Rename(old, dst) == nil {
			return
		}
		if err := syscall.Rename(dst, moved); err != nil {
			logx.Printf("%s could not be removed again: %v", to, err)
		}
		if replaced != nil && replaced.IsDir() {
			os.Mkdir(dst, replaced.Mode().Perm())
		}
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	putBack := func() {}
	if root.Kind == KindDir {
		// What is left out in the folder is in the local store already.
		if putBack, err = w.moveKept(from, to); err != nil {
			undo()
			return err
		}
	}
	if !root.Remote && !w.pendingLocked(from) {
		w.removeLocked(root)
		return nil
	}
	if err := w.enqueueLocked(&journal.Op{Kind: journal.OpDelete, Path: from, Recursive: root.Kind == KindDir}); err != nil {
		putBack()
		undo()
		return err
	}
	return nil
}

// copyNode writes the node's content to dst and returns the sha256 and ETag of what it wrote.
func (w *Workspace) copyNode(ctx context.Context, n *Node, dst io.Writer) (sha, etag string, err error) {
	f := &File{w: w, n: n}
	f.snapshot()
	src, err := f.wholeObject(ctx)
	if err != nil {
		return "", "", err
	}
	defer src.Close()
	w.mu.Lock()
	if f.etag == "" && n.SHA == f.objSHA {
		// The listing had no ETag for this file; the download brought it.
		f.etag = n.ETag
	}
	w.mu.Unlock()
	if _, err := io.Copy(dst, src); err != nil {
		return "", "", errnoOf(err)
	}
	return f.objSHA, f.etag, nil
}

// exportNode writes the node's content to the new file dst.
func (w *Workspace) exportNode(ctx context.Context, n *Node, dst string) error {
	w.mu.Lock()
	mode := n.Mode
	w.mu.Unlock()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, os.FileMode(mode))
	if err != nil {
		return errnoOf(err)
	}
	defer out.Close()
	_, _, err = w.copyNode(ctx, n, out)
	return err
}

// serverPathLocked returns p with the names the tree holds. The server keeps the name a path was created with, so a
// local readme.md can be its README.md; writes, their records and change events all use the server's name.
func (w *Workspace) serverPathLocked(p string) string {
	cur, out := w.root, ""
	names := strings.Split(strings.TrimPrefix(p, "/"), "/")
	for i, name := range names {
		next := cur.kids[pathkey.Key(name)]
		if next == nil {
			return out + "/" + strings.Join(names[i:], "/")
		}
		out += "/" + next.name
		cur = next
	}
	return out
}

// queuedLocked returns the number of the last write of kind waiting for p, or 0.
func (w *Workspace) queuedLocked(kind, p string) uint64 {
	for i := len(w.queue) - 1; i >= 0; i-- {
		if q := w.queue[i]; q.Path == p && q.Kind == kind {
			return q.Seq
		}
	}
	return 0
}

// PutFromFile stores the content of f in the cache and queues its upload to p. It returns the journal number of that
// write, or 0 when the server already has the content and mode. Used by sync.
func (w *Workspace) PutFromFile(p string, f *os.File, mode uint32) (uint64, error) {
	if err := w.writable(p); err != nil {
		return 0, err
	}
	var occurred string
	if fi, err := f.Stat(); err == nil {
		occurred = occurredAt(fi.ModTime())
	}
	sha, size, err := w.store.Ingest(f, true)
	if err != nil {
		return 0, err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	p = w.serverPathLocked(p)
	dir, _ := pathkey.Split(p)
	w.ensureDirLocked(dir)
	created := true
	if n := w.lookupLocked(p); n != nil {
		if n.Kind == KindFile && n.SHA == sha && n.Mode == normMode(mode) {
			// Without an ETag the content is a write of ours: still queued, or refused and so to be sent again.
			if seq := w.queuedLocked(journal.OpPut, p); seq != 0 || n.ETag != "" {
				return seq, nil
			}
		}
		created = !n.Remote
	}
	op := &journal.Op{
		Kind: journal.OpPut, Path: p, SHA256: sha, Size: size, Mode: normMode(mode), Created: created, OccurredAt: occurred,
	}
	err = w.enqueueLocked(op)
	return op.Seq, err
}

// PutSymlink queues a link that replaces whatever file or link is at p. It returns what PutFromFile returns. Used by
// sync.
func (w *Workspace) PutSymlink(p, target string) (uint64, error) {
	if err := w.writable(p); err != nil {
		return 0, err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	p = w.serverPathLocked(p)
	if n := w.lookupLocked(p); n != nil {
		if n.Kind == KindSymlink && n.Target == target {
			if seq := w.queuedLocked(journal.OpSymlink, p); seq != 0 || n.Remote {
				return seq, nil
			}
		}
		if n.Kind == KindDir {
			return 0, syscall.EISDIR
		}
		if n.Remote || w.pendingLocked(p) {
			if err := w.enqueueLocked(&journal.Op{Kind: journal.OpDelete, Path: p}); err != nil {
				return 0, err
			}
		}
	}
	op := &journal.Op{Kind: journal.OpSymlink, Path: p, Target: target, Created: true}
	err := w.enqueueLocked(op)
	return op.Seq, err
}

// PutDir queues a directory. It returns what PutFromFile returns. Used by sync.
func (w *Workspace) PutDir(p string) (uint64, error) {
	if err := w.writable(p); err != nil {
		return 0, err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	p = w.serverPathLocked(p)
	if n := w.lookupLocked(p); n != nil {
		if n.Kind != KindDir {
			return 0, syscall.ENOTDIR
		}
		if seq := w.queuedLocked(journal.OpMkdir, p); seq != 0 || n.Remote {
			return seq, nil
		}
	}
	op := &journal.Op{Kind: journal.OpMkdir, Path: p, Created: true}
	err := w.enqueueLocked(op)
	return op.Seq, err
}

// occurredAt formats a file's modification time for occurred_at: UTC, millisecond precision (what the server keeps).
// A time before 1970 or more than a day ahead is a clock or archive artefact, not when the content happened, and is
// left out.
func occurredAt(t time.Time) string {
	if t.Before(time.Unix(0, 0)) || t.After(time.Now().Add(24*time.Hour)) {
		return ""
	}
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

// RemovePath deletes a path and everything under it. Used by sync.
func (w *Workspace) RemovePath(p string) error {
	if err := w.writable(p); err != nil {
		return err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	p = w.serverPathLocked(p)
	n := w.lookupLocked(p)
	if n == nil {
		return nil
	}
	if !n.Remote && !w.pendingLocked(p) {
		w.removeLocked(n)
		return nil
	}
	return w.enqueueLocked(&journal.Op{Kind: journal.OpDelete, Path: p, Recursive: n.Kind == KindDir})
}

// NodeInfo is a snapshot of one tree node, for sync.
type NodeInfo struct {
	Path   string
	Kind   Kind
	Size   int64
	Mode   uint32
	ETag   string
	SHA    string
	Target string
	// Local means the server does not have the node as it is here: a write still queued or refused.
	Local bool
}

// Snapshot returns every node.
func (w *Workspace) Snapshot() []NodeInfo {
	w.mu.Lock()
	defer w.mu.Unlock()
	var out []NodeInfo
	var walk func(n *Node)
	walk = func(n *Node) {
		for _, k := range n.kids {
			if k.virtual {
				continue
			}
			out = append(out, nodeInfo(k))
			if k.Kind == KindDir {
				walk(k)
			}
		}
	}
	walk(w.root)
	return out
}

func nodeInfo(n *Node) NodeInfo {
	return NodeInfo{Path: n.path(), Kind: n.Kind, Size: n.Size, Mode: n.Mode, ETag: n.ETag, SHA: n.SHA, Target: n.Target,
		Local: n.local()}
}

func (n *Node) local() bool {
	return !n.Remote || n.Kind == KindFile && n.ETag == "" && n.SHA != ""
}

// Info returns the snapshot of one path.
func (w *Workspace) Info(p string) (NodeInfo, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	n := w.lookupLocked(p)
	if n == nil {
		return NodeInfo{}, false
	}
	return nodeInfo(n), true
}

// Pending reports whether the path has writes not yet uploaded.
func (w *Workspace) Pending(p string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.queue) > 0 && w.pendingLocked(w.serverPathLocked(p))
}

// Sending returns the sha256 of the content that is being sent to p, or "".
func (w *Workspace) Sending(p string) string {
	w.mu.Lock()
	defer w.mu.Unlock()
	p = w.serverPathLocked(p)
	for _, q := range w.queue {
		if q.inflight && q.Kind == journal.OpPut && q.Path == p {
			return q.SHA256
		}
	}
	return ""
}

// ExportTo writes a file's content to dst and returns the sha256 and ETag of what it wrote. Used by sync's pull.
func (w *Workspace) ExportTo(ctx context.Context, p string, dst io.Writer) (sha, etag string, err error) {
	w.mu.Lock()
	n := w.lookupLocked(p)
	w.mu.Unlock()
	if n == nil || n.Kind != KindFile {
		return "", "", syscall.ENOENT
	}
	return w.copyNode(ctx, n, dst)
}

// ContentSHA returns the sha256 of a file's current content. The listing of a file unchanged since main has none; the
// file is then downloaded into the cache. Used by sync's pull.
func (w *Workspace) ContentSHA(ctx context.Context, p string) (string, error) {
	w.mu.Lock()
	n := w.lookupLocked(p)
	w.mu.Unlock()
	if n == nil || n.Kind != KindFile {
		return "", syscall.ENOENT
	}
	f := &File{w: w, n: n}
	f.snapshot()
	if f.sha != "" {
		return f.sha, nil
	}
	r, err := f.wholeObject(ctx)
	if err != nil {
		return "", err
	}
	r.Close()
	return f.objSHA, nil
}
