// Package syncer implements mirabase sync: a synchronised directory for hosts without FUSE.
//
// It is another front end of workspace, not a second implementation: local changes found by scanning go through the
// same journal and uploader, and remote changes arrive on the same change feed. The manifest records the last state of
// each path that the server is known to have, which is how a local change is told apart from a remote one, and next to
// it what was queued since. A queued write the server refuses therefore stays a local change.
package syncer

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"iter"
	"maps"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/fsnotify/fsnotify"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/confine"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/ignore"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/logx"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
)

// defaultRules tell what the user's rules leave out from what is always left out.
var defaultRules = ignore.New("")

// maxNames limits the paths one message names.
const maxNames = 20

// ManifestFile is the name of the manifest in the state directory.
const ManifestFile = "sync-manifest.json"

const tmpPrefix = ".mirabase.tmp."

// refusedRetry is how long the watching mode leaves a refused path alone before it sends it again unasked. An edit,
// drain and every new run send it at once.
const refusedRetry = 5 * time.Minute

type entry struct {
	Kind   string `json:"kind"`
	Size   int64  `json:"size,omitempty"`
	MTime  int64  `json:"mtime_ns,omitempty"`
	SHA    string `json:"sha256,omitempty"`
	ETag   string `json:"etag,omitempty"`
	Mode   uint32 `json:"mode,omitempty"`
	Target string `json:"target,omitempty"`

	// Sent is the state queued for upload and not yet known to be on the server; the fields above stay what the server
	// had before, with an empty Kind for a new path. Seq is its journal number, set only in Sent.
	Sent *entry `json:"sent,omitempty"`
	Seq  uint64 `json:"seq,omitempty"`

	// Unsure means that the branch the entry was synced with is gone, and nothing says whether it was merged. The next
	// pull compares the entry with the new branch and forgets it unless the server has that content.
	Unsure bool `json:"unsure,omitempty"`

	// Gone means that a deletion of what the fields above describe was queued, because something of another kind took its
	// place here. When that is not sent, the entry no longer says what the server has.
	Gone bool `json:"gone,omitempty"`
}

// refusal is a local state the server refused.
type refusal struct {
	*entry
	at time.Time
}

// Syncer runs one synchronised directory.
type Syncer struct {
	w        *workspace.Workspace
	dir      string
	stateDir string

	mu   sync.Mutex // serialises scan and pull
	root *os.Root   // dir, open for one cycle
	// dirs are the directories, not links, that lstat has found.
	dirs     map[string]bool
	manifest map[string]*entry
	refused  map[string]*refusal
	// earlier holds the numbers of the refused writes that an earlier run has named.
	earlier map[uint64]bool
	// byKey maps the server's comparison key of a path to its name here, which can differ (README.md and readme.md);
	// keys caches pathkey.Key.
	byKey, keys map[string]string
	// problems are the paths this cycle could not sync, with the reason; the scan leaves alone what the pull put here.
	problems, reported map[string]string
	retry, watching    bool

	remoteMu sync.Mutex
	remote   map[string]bool
	full     bool
	wake     chan struct{}

	// here and space are the texts of .mirabaseignore here and in the Space, nil without one; spaceKind is what the Space
	// has under that name. changes counts what may have changed the Space's rules, and spaceAt is its value when they were
	// last read. ownRules are those of here alone; userRules reports whether rules besides the defaults hold.
	here, space *string
	spaceKind   workspace.Kind
	changes     atomic.Uint64
	spaceAt     uint64
	ownRules    *ignore.Matcher
	userRules   bool
	rules       rulesState
	scan        atomic.Pointer[scanned]
	read        map[string]readFile // scanned.read of the scan that runs
	before      map[string]readFile // and of the one before it
	keepOpen    map[string]bool     // the keys of files that were replaced after a scan had read them
	missed      map[string]misses   // by path
	watcher     *fsnotify.Watcher

	stats Stats
}

// Stats counts what the scans and pulls of this Syncer did, path by path. A path is counted once per kind however
// many cycles touch it. Uploaded and Deleted are queued writes: `drain` says whether they reached the server.
type Stats struct {
	// Uploaded: local files and links whose content the server's branch did not have, queued for upload.
	Uploaded map[string]bool
	// Unchanged: local files already identical on the branch, not uploaded again.
	Unchanged map[string]bool
	// Deleted: paths removed locally, queued for deletion on the branch.
	Deleted map[string]bool
	// Downloaded: files written into the directory from the branch.
	Downloaded map[string]bool
	// Rejected: local paths the server does not accept (a name it refuses), skipped and named in the drain report.
	Rejected map[string]bool
	// LeftOut: paths, a folder with a slash at its end, that only the user's rules keep out, nil without such rules.
	// True means that the server has the path, or a file in the folder, as after a sync before the rule was written;
	// the path need not be here then.
	LeftOut map[string]bool
}

func addPath(set *map[string]bool, p string) {
	if *set == nil {
		*set = map[string]bool{}
	}
	(*set)[p] = true
}

// Stats returns a copy of the counts so far.
func (s *Syncer) Stats() Stats {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := func(m map[string]bool) map[string]bool {
		out := make(map[string]bool, len(m))
		for k := range m {
			out[k] = true
		}
		return out
	}
	// A later cycle finds a file it uploaded or downloaded unchanged; it counts once, as what happened to it first.
	unchanged := map[string]bool{}
	for p := range s.stats.Unchanged {
		if !s.stats.Uploaded[p] && !s.stats.Downloaded[p] {
			unchanged[p] = true
		}
	}
	return Stats{Uploaded: cp(s.stats.Uploaded), Unchanged: unchanged, Deleted: cp(s.stats.Deleted),
		Downloaded: cp(s.stats.Downloaded), Rejected: cp(s.stats.Rejected), LeftOut: maps.Clone(s.stats.LeftOut)}
}

// New builds a Syncer and installs its callbacks on w. Call it before Workspace.Start.
func New(w *workspace.Workspace, dir, stateDir string) *Syncer {
	s := &Syncer{w: w, dir: dir, stateDir: stateDir, manifest: map[string]*entry{}, refused: map[string]*refusal{},
		keys: map[string]string{}, retry: true, remote: map[string]bool{}, wake: make(chan struct{}, 1),
		keepOpen: map[string]bool{}, missed: map[string]misses{}}
	s.loadManifest()
	fails, _ := journal.Failures(filepath.Join(stateDir, "journal"))
	s.earlier = make(map[uint64]bool, len(fails))
	for _, f := range fails {
		s.earlier[f.Op.Seq] = true
	}
	s.loadRules()
	s.changes.Store(1) // The Space's rules are not read yet.
	w.Stale, w.Rescan = s.Stale, s.Rescan
	w.RulesUnread = func() { s.changes.Add(1) }
	w.OnRemoteChange = func(p string) {
		if pathkey.Key(p) == rulesPath {
			s.changes.Add(1)
		}
		s.remoteMu.Lock()
		s.remote[p] = true
		s.remoteMu.Unlock()
		s.poke()
	}
	w.OnRefresh = func() {
		s.changes.Add(1)
		s.remoteMu.Lock()
		s.full = true
		s.remoteMu.Unlock()
		s.poke()
	}
	w.BeforeDrain = func(ctx context.Context) {
		s.mu.Lock()
		// `sync --once` drains right after its scan: what the server has just refused is not worth a second attempt.
		s.retry = s.retry || s.watching
		s.mu.Unlock()
		if err := s.Cycle(ctx); err != nil {
			logx.Printf("scan before drain failed: %v", err)
		}
	}
	return s
}

func (s *Syncer) poke() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// StillThere counts the files and links that the manifest in stateDir says were synced with dir, and how many of them
// dir still has. It changes nothing.
func StillThere(stateDir, dir string) (synced, there int, err error) {
	b, err := os.ReadFile(filepath.Join(stateDir, ManifestFile))
	if errors.Is(err, os.ErrNotExist) {
		return 0, 0, nil
	}
	if err != nil {
		return 0, 0, err
	}
	var m map[string]*entry
	if json.Unmarshal(b, &m) != nil {
		// loadManifest reads nothing from it either.
		return 0, 0, nil
	}
	for p, e := range m {
		if e != nil && e.Sent != nil {
			e = e.Sent
		}
		if e == nil || e.Kind != "file" && e.Kind != "symlink" {
			continue
		}
		synced++
		if _, err := os.Lstat(filepath.Join(dir, filepath.FromSlash(p))); err == nil {
			there++
		} else if !absent(err) {
			return 0, 0, err
		}
	}
	return synced, there, nil
}

// MarkUnsure marks everything the manifest in stateDir says as unsure, for a directory whose branch is gone.
func MarkUnsure(stateDir string) error {
	return markUnsure(stateDir, func(*entry) bool { return true })
}

// MarkLinksUnsure marks the symbolic links in the manifest as unsure, for a directory whose branch is merged. A merge
// leaves links out, so the next branch does not have them, and that is not a deletion of the ones here.
func MarkLinksUnsure(stateDir string) error {
	return markUnsure(stateDir, func(e *entry) bool { return e.Kind == "symlink" })
}

func markUnsure(stateDir string, which func(*entry) bool) error {
	p := filepath.Join(stateDir, ManifestFile)
	b, err := os.ReadFile(p)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var m map[string]*entry
	if json.Unmarshal(b, &m) != nil {
		// loadManifest reads nothing from it either.
		return os.Remove(p)
	}
	for _, e := range m {
		if e == nil {
			continue
		}
		if which(e) {
			e.Unsure = true
		}
		if e.Sent != nil && which(e.Sent) {
			e.Sent.Unsure = true
		}
	}
	if b, err = json.Marshal(m); err != nil {
		return err
	}
	if err := os.WriteFile(p+".tmp", b, 0o600); err != nil {
		return err
	}
	return os.Rename(p+".tmp", p)
}

func (s *Syncer) manifestPath() string { return filepath.Join(s.stateDir, ManifestFile) }

func (s *Syncer) loadManifest() {
	b, err := os.ReadFile(s.manifestPath())
	if err != nil {
		return
	}
	_ = json.Unmarshal(b, &s.manifest)
	for p, e := range s.manifest {
		if e == nil || !path.IsAbs(p) || path.Clean(p) != p || p == "/" || isSystem(p) {
			delete(s.manifest, p)
		}
	}
	s.dropBelowLinks()
	// Older versions recorded a write as synced when it was queued: a file then has no ETag, and a refused link or
	// directory is in the failure list.
	refused := map[string]bool{}
	fails, _ := journal.Failures(filepath.Join(s.stateDir, "journal"))
	for _, f := range fails {
		refused[f.Op.Path] = f.Op.Kind == journal.OpSymlink || f.Op.Kind == journal.OpMkdir
	}
	for p, e := range s.manifest {
		if e.Sent == nil && (e.Kind == "file" && e.ETag == "" || e.Kind != "file" && refused[p]) {
			s.manifest[p] = &entry{Sent: e}
		}
	}
}

// dropBelowLinks drops the paths below a link. Up to 0.11.8 sync could write files of the server through one, so it
// names the link: the next cycle may replace it.
func (s *Syncer) dropBelowLinks() {
	links := map[string]string{}
	for p, e := range s.manifest {
		if e.Sent != nil {
			e = e.Sent
		}
		if e.Kind == "symlink" {
			links[p] = e.Target
		}
	}
	named := map[string]bool{}
	for p := range s.manifest {
		for dir := path.Dir(p); dir != "/"; dir = path.Dir(dir) {
			target, ok := links[dir]
			if !ok {
				continue
			}
			delete(s.manifest, p)
			if !named[dir] {
				named[dir] = true
				logx.Printf("an older version of mirabase may have written files through the link %s to %s; look there for files that you do not know",
					pathkey.Display(s.abs(dir)), pathkey.Display(target))
			}
		}
	}
}

func (s *Syncer) saveManifest() {
	b, err := json.Marshal(s.manifest)
	if err != nil {
		return
	}
	tmp := s.manifestPath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err == nil {
		os.Rename(tmp, s.manifestPath())
	}
}

func (s *Syncer) abs(p string) string { return filepath.Join(s.dir, filepath.FromSlash(p)) }

// rel is the path below s.root.
func rel(p string) string { return strings.TrimPrefix(p, "/") }

// Cycle pulls, then scans. Pull comes first: otherwise a file just pulled would be taken for a local change. A path
// that cannot be synced is left as it is, here and on the server, and named in the drain report; the others go on.
func (s *Syncer) Cycle(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.runLocked(ctx)
}

func (s *Syncer) runLocked(ctx context.Context) error {
	s.problems = map[string]string{}
	err := s.cycleLocked(ctx)
	s.saveManifest()
	if ctx.Err() != nil {
		return err
	}
	if err != nil {
		s.scan.Store(nil) // The next Rescan runs a cycle, also when the last scan would still hold: it clears this.
		s.problem("/", err)
	}
	s.retry = false
	s.saveProblems()
	return err
}

func (s *Syncer) cycleLocked(ctx context.Context) error {
	// A missing directory is not a directory whose files were all deleted.
	root, err := os.OpenRoot(s.dir)
	if err != nil {
		return fmt.Errorf("read the synced directory: %w", cause(err))
	}
	defer root.Close()
	s.root, s.dirs = root, map[string]bool{}
	s.settle(ctx)
	s.index()
	if err := s.pullRules(ctx); err != nil {
		return err
	}
	for {
		here, space := s.here, s.space
		if err := s.pullLocked(ctx); err != nil {
			return err
		}
		// The rules can have changed while the pull downloaded: a new one holds, and what an old one left out is pulled.
		if err := s.pullRules(ctx); err != nil {
			return err
		}
		if same(here, s.here) && same(space, s.space) {
			break
		}
	}
	s.index()
	return s.scanLocked(ctx)
}

func (s *Syncer) problem(p string, err error) { s.problems[p] = cause(err).Error() }

// blocked reports whether the path or a directory above it could not be synced in this cycle.
func (s *Syncer) blocked(p string) bool {
	for ; p != "/"; p, _ = pathkey.Split(p) {
		if _, ok := s.problems[p]; ok {
			return true
		}
	}
	return false
}

// saveProblems writes the list drain reports and logs each entry when it is new.
func (s *Syncer) saveProblems() {
	list := make([]workspace.NotSynced, 0, len(s.problems))
	for p, reason := range s.problems {
		list = append(list, workspace.NotSynced{Path: p, Reason: reason})
		if s.reported[p] != reason {
			logx.Printf("not synced: %s: %s", pathkey.Display(p), reason)
		}
	}
	s.reported = s.problems
	sort.Slice(list, func(a, b int) bool { return list[a].Path < list[b].Path })
	if err := s.w.SaveNotSynced(list); err != nil {
		logx.Printf("writing the list of paths not synced failed: %v", err)
	}
}

// cause drops the operation and the absolute path from a file error: the report names the path already.
func cause(err error) error {
	var pe *fs.PathError
	var le *os.LinkError
	switch {
	case errors.As(err, &pe):
		return pe.Err
	case errors.As(err, &le):
		return le.Err
	}
	return err
}

// absent reports whether a file error means that nothing is there. Any other error says nothing about the path.
func absent(err error) bool {
	return errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOTDIR)
}

// settle moves queued states that reached the server into the manifest. One that did not was refused: the manifest
// keeps what the server had before, and the scan finds the local state as a change again.
func (s *Syncer) settle(ctx context.Context) {
	known, err := s.w.ForgetRefused(ctx)
	if err != nil {
		logx.Printf("reading the tree after a refused write failed, will retry: %v", err)
	}
	for p, e := range s.manifest {
		q := e.Sent
		if q == nil || s.w.Pending(p) {
			continue
		}
		n, ok := s.w.Info(p)
		here := ok && !n.Local && sameAs(q, &n)
		if here || s.w.Accepted(p, q.Seq) || q.Seq == 0 && q.SHA != "" && s.w.LastAccepted(p) == q.SHA {
			q.Seq = 0
			if here {
				q.ETag = n.ETag
			}
			s.manifest[p] = q
			delete(s.refused, p)
			delete(s.missed, p)
			continue
		}
		if !known {
			continue
		}
		s.refused[p] = &refusal{entry: q, at: time.Now()}
		e.Sent = nil
		if e.Kind == "" || e.Gone && !ok {
			delete(s.manifest, p)
		}
		e.Gone = false
	}
}

// sameAs reports whether the entry is the state of the server's node.
func sameAs(e *entry, n *workspace.NodeInfo) bool {
	switch n.Kind {
	case workspace.KindDir:
		return e.Kind == "dir"
	case workspace.KindSymlink:
		return e.Kind == "symlink" && e.Target == n.Target
	}
	return e.Kind == "file" && n.SHA != "" && e.SHA == n.SHA && e.Mode == n.Mode
}

func (s *Syncer) key(p string) string {
	k, ok := s.keys[p]
	if !ok {
		k = pathkey.Key(p)
		s.keys[p] = k
	}
	return k
}

// index rebuilds byKey. A manifest of an older version can hold two names the server treats as one; the one whose
// content the server has stays, and the scan names the other.
func (s *Syncer) index() {
	s.byKey = make(map[string]string, len(s.manifest))
	for p := range s.manifest {
		k := s.key(p)
		other, dup := s.byKey[k]
		if dup {
			n, _ := s.w.Info(p)
			a, b := sameAs(s.manifest[p], &n), sameAs(s.manifest[other], &n)
			if b && !a || a == b && other < p {
				p, other = other, p
			}
			delete(s.manifest, other)
		}
		s.byKey[k] = p
	}
}

// localName returns the name a server path has here.
func (s *Syncer) localName(p string) string {
	if have, ok := s.byKey[s.key(p)]; ok {
		return have
	}
	dir, name := pathkey.Split(p)
	if dir == "/" {
		return p
	}
	return pathkey.Join(s.localName(dir), name)
}

// local is what a path is in the directory now. Kind is empty when nothing is there.
type local struct {
	entry
	other bool // neither a file, a directory nor a link
}

// icloudSuffix ends the name of the placeholder .Note.md.icloud, which older versions of macOS put in the place of a file
// that iCloud Drive moved off the disk. The file is neither deleted nor here to be read.
const icloudSuffix = ".icloud"

var errInICloud = errors.New("it is in iCloud and not on this disk; download it in Finder, then sync again")

// inICloud returns the path of the file that the placeholder p stands for, or "".
func inICloud(p string) string {
	dir, name := pathkey.Split(p)
	file, ok := strings.CutSuffix(name, icloudSuffix)
	if file, dot := strings.CutPrefix(file, "."); ok && dot && file != "" {
		return pathkey.Join(dir, file)
	}
	return ""
}

// lstat does not follow a link anywhere in the path: what is below a link is not in the synced directory and does not
// exist.
func (s *Syncer) lstat(p string) (fs.FileInfo, error) {
	if dir := path.Dir(p); dir != "/" && !s.dirs[dir] {
		fi, err := s.lstat(dir)
		if err != nil {
			return nil, err
		}
		if !fi.IsDir() {
			return nil, fs.ErrNotExist
		}
		s.dirs[dir] = true
	}
	return os.Lstat(s.abs(p))
}

// remove deletes a file, a link or an empty directory.
func (s *Syncer) remove(p string) error {
	clear(s.dirs)
	if err := confine.Parents(s.root, rel(p)); err != nil {
		return err
	}
	return s.root.Remove(rel(p))
}

// rename moves a path within the synced directory, never through a link.
func (s *Syncer) rename(from, to string) error {
	clear(s.dirs)
	if err := confine.Parents(s.root, to); err != nil {
		return err
	}
	return s.root.Rename(from, to)
}

func (s *Syncer) look(p string) (local, error) {
	fi, err := s.lstat(p)
	if err != nil {
		if absent(err) {
			dir, name := path.Split(p)
			if _, err := s.lstat(dir + "." + name + icloudSuffix); err == nil {
				return local{}, errInICloud
			}
			return local{}, nil
		}
		return local{}, err
	}
	l := local{entry: entry{Size: fi.Size(), MTime: fi.ModTime().UnixNano()}}
	switch {
	case fi.IsDir():
		l.entry = entry{Kind: "dir"}
	case fi.Mode()&os.ModeSymlink != 0:
		l.Kind = "symlink"
		l.Target, err = os.Readlink(s.abs(p))
	case fi.Mode().IsRegular():
		l.Kind, l.Mode = "file", modeOf(fi)
	default:
		l.Kind, l.other = "file", true
	}
	return l, err
}

func (s *Syncer) hashFile(p string) (string, error) {
	f, err := s.root.Open(rel(p))
	if err != nil {
		return "", err
	}
	defer f.Close()
	return hash(f)
}

func hash(r io.Reader) (string, error) {
	h := sha256.New()
	if _, err := io.Copy(h, r); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// localChanged reports whether what is there differs from the manifest entry. The executable bit is left to the scan.
func (s *Syncer) localChanged(p string, have local, e *entry) bool {
	if have.Kind != e.Kind || have.other {
		return true
	}
	switch e.Kind {
	case "file":
		if have.Size == e.Size && have.MTime == e.MTime {
			return false
		}
		if have.Size != e.Size {
			return true
		}
		sum, err := s.hashFile(p)
		return err != nil || sum != e.SHA
	case "symlink":
		return have.Target != e.Target
	}
	return false
}

// pullLocked writes the remote state into the directory. Paths with unpushed local changes are left alone, unless the
// server's version changed too: then keepBoth keeps both.
func (s *Syncer) pullLocked(ctx context.Context) error {
	s.remoteMu.Lock()
	s.remote, s.full = map[string]bool{}, false
	s.remoteMu.Unlock()
	nodes := s.w.Snapshot()
	sort.Slice(nodes, func(a, b int) bool { return nodes[a].Path < nodes[b].Path })
	seen := map[string]bool{}
	var overDirs []*workspace.NodeInfo
	for i := range nodes {
		n := &nodes[i]
		p := s.localName(n.Path)
		seen[p] = true
		if s.isRules(p) {
			continue // pullRules has done it.
		}
		overDir, err := s.pullNode(ctx, n, p)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if overDir {
			overDirs = append(overDirs, n)
		}
		if err != nil {
			s.problem(p, err)
		}
	}
	// Remove paths deleted remotely and untouched locally, deepest first.
	var gone []string
	for p := range s.manifest {
		if !seen[p] {
			gone = append(gone, p)
		}
	}
	sort.Slice(gone, func(a, b int) bool { return len(gone[a]) > len(gone[b]) })
	var kept []string
	for _, p := range gone {
		if s.isRules(p) {
			continue
		}
		again, err := s.pullDeleted(p)
		if err != nil {
			s.problem(p, err)
		}
		if again {
			kept = append(kept, p)
		}
	}
	if len(kept) > 0 {
		uploadedAgain(kept)
	}
	// By now a directory that became a file on the server is empty, unless something in it is only here.
	for _, n := range overDirs {
		p := s.localName(n.Path)
		if err := s.remove(p); err != nil && !absent(err) {
			s.problem(p, errors.New("the server has a file with this name, and the folder here holds files the server does not have; rename the folder or move them"))
			continue
		}
		if err := s.place(ctx, n, p, local{}, false); err != nil {
			s.problem(p, err)
		}
	}
	return ctx.Err()
}

// pullNode brings a path that the server has here, unless it stays as it is. For what it reports see pullOne.
func (s *Syncer) pullNode(ctx context.Context, n *workspace.NodeInfo, p string) (overDir bool, err error) {
	e := s.manifest[p]
	if e != nil && e.Sent != nil || n.Local || s.w.Pending(n.Path) || s.blocked(p) {
		return false, nil
	}
	if s.w.Ignored(p, n.Kind == workspace.KindDir, true) {
		// What is here stays here, whatever happens to the path on the server from now on. Without the entry it is new
		// when the rule goes.
		delete(s.manifest, p)
		return false, nil
	}
	if e != nil && e.Unsure {
		changed, err := s.remoteChanged(ctx, n, e)
		if err != nil {
			return false, err
		}
		if e.Unsure = false; changed {
			delete(s.manifest, p)
			e = nil
		}
	}
	return s.pullOne(ctx, n, p, e)
}

// pullDeleted removes a path here that the server no longer has, unless it was changed here. It reports true for a file
// that stays and is uploaded, because the branch it was synced with is gone.
func (s *Syncer) pullDeleted(p string) (again bool, err error) {
	e := s.manifest[p]
	if e.Sent != nil || s.w.Pending(p) {
		return false, nil
	}
	if s.w.Ignored(p, e.Kind == "dir", true) {
		delete(s.manifest, p) // as in pullNode
		return false, nil
	}
	if e.Unsure {
		// Perhaps it is only here: it stays, and the scan uploads it.
		delete(s.manifest, p)
		have, err := s.look(p)
		return err == nil && have.Kind == "file", nil
	}
	have, err := s.look(p)
	if err != nil {
		return false, nil
	}
	if have.Kind != "" {
		if s.localChanged(p, have, e) {
			return false, nil
		}
		if err := s.remove(p); err != nil && !absent(err) {
			// A directory that still holds ignored or new content stays.
			if e.Kind != "dir" {
				err = fmt.Errorf("deleted on the server, but cannot be deleted here: %w", cause(err))
				return false, err
			}
			return false, nil
		}
	}
	delete(s.manifest, p)
	return false, nil
}

// uploadedAgain names the files for which pullDeleted reported true.
func uploadedAgain(paths []string) {
	// One of them may be a file that somebody deleted in the Space after the branch was merged.
	logx.Printf("the previous branch is gone and this one does not have these files, so they are uploaded again: %s", names(paths))
}

// pullOne brings one path to the server's state where that loses nothing. It reports true for a local directory where
// the server has a file or link, which has to wait until the directory's own paths are done.
func (s *Syncer) pullOne(ctx context.Context, n *workspace.NodeInfo, p string, e *entry) (overDir bool, err error) {
	have, err := s.look(p)
	if errors.Is(err, fs.ErrPermission) {
		// The scan names the directory it cannot read, once instead of once per path in it.
		return false, nil
	}
	if err != nil {
		return false, err
	}
	changed, err := s.remoteChanged(ctx, n, e)
	if err != nil {
		return false, err
	}
	own := n.Kind == workspace.KindFile && n.ETag != "" && s.w.OwnWrite(n.Path, n.ETag)
	switch {
	case !changed:
		if e.Kind == "file" && e.Mode != n.Mode {
			if have.Kind == "file" && have.Mode == e.Mode {
				s.root.Chmod(rel(p), os.FileMode(n.Mode))
			}
			e.Mode = n.Mode
		}
		return false, nil
	case have.Kind == "":
		if e != nil {
			if own {
				return false, nil
			}
			logx.Printf("%s was deleted here but changed on the server; restoring the server's version", p)
		}
		return false, s.place(ctx, n, p, have, false)
	case have.other:
		return false, errors.New("something that is not a file, folder or link is in the way of the server's version")
	case have.Kind == "dir" && n.Kind != workspace.KindDir:
		return true, nil
	case e != nil && !s.localChanged(p, have, e):
		return false, s.place(ctx, n, p, have, false)
	}
	// Changed on both sides, or here before the first sync.
	same, err := s.sameContent(ctx, n, p, have)
	switch {
	case err != nil:
		return false, err
	case same != nil:
		s.manifest[p] = same
		return false, nil
	case own:
		// The server has an earlier upload of this machine: a plain edit.
		return false, nil
	}
	return false, s.place(ctx, n, p, have, true)
}

// remoteChanged reports whether the server's version is no longer the one the manifest has.
func (s *Syncer) remoteChanged(ctx context.Context, n *workspace.NodeInfo, e *entry) (bool, error) {
	if e == nil {
		return true, nil
	}
	if n.Kind != workspace.KindFile || e.Kind != "file" {
		return !sameAs(e, n), nil
	}
	if n.ETag != "" && n.ETag == e.ETag {
		return false, nil
	}
	sum, err := s.serverSHA(ctx, n)
	if err != nil || sum != e.SHA {
		return true, err
	}
	// Same content with a new ETag, typically our own upload.
	if n.ETag != "" {
		e.ETag = n.ETag
	}
	return false, nil
}

func (s *Syncer) serverSHA(ctx context.Context, n *workspace.NodeInfo) (string, error) {
	if n.SHA != "" {
		return n.SHA, nil
	}
	sum, err := s.w.ContentSHA(ctx, n.Path)
	if err != nil {
		return "", fmt.Errorf("the server's version could not be read: %w", err)
	}
	return sum, nil
}

// sameContent returns the manifest entry of a local path that already is what the server has, else nil.
func (s *Syncer) sameContent(ctx context.Context, n *workspace.NodeInfo, p string, have local) (*entry, error) {
	if n.Kind != workspace.KindFile || have.Kind != "file" {
		if sameAs(&have.entry, n) {
			return &have.entry, nil
		}
		return nil, nil
	}
	if n.ETag != "" && n.Size != have.Size {
		return nil, nil
	}
	want, err := s.serverSHA(ctx, n)
	if err != nil {
		return nil, err
	}
	sum, err := s.hashFile(p)
	if err != nil {
		return nil, unreadable(err)
	}
	if sum != want {
		return nil, nil
	}
	e := have.entry
	e.SHA, e.ETag, e.Mode = sum, n.ETag, n.Mode
	return &e, nil
}

// place writes the server's version at p, where have was found. It is written next to p and renamed, so readers never
// see a partial file. With keep, what is there moves to a conflict copy first, which the scan uploads as a new file.
// Nothing is written through a link.
func (s *Syncer) place(ctx context.Context, n *workspace.NodeInfo, p string, have local, keep bool) error {
	dst := rel(p)
	if err := confine.MkdirAll(s.root, path.Dir(dst)); errors.Is(err, confine.ErrSymlink) {
		return fmt.Errorf("the path %w, and sync writes nothing through a link; move the link away", err)
	} else if err != nil {
		return err
	}
	tmp := path.Join(path.Dir(dst), tmpPrefix+rand.Text())
	defer s.root.Remove(tmp)
	e := &entry{Kind: "dir"}
	switch n.Kind {
	case workspace.KindDir:
	case workspace.KindSymlink:
		if err := s.root.Symlink(n.Target, tmp); err != nil {
			return err
		}
		e = &entry{Kind: "symlink", Target: n.Target}
	default:
		f, err := s.root.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err != nil {
			return err
		}
		defer f.Close()
		sum, etag, err := s.w.ExportTo(ctx, n.Path, f)
		if err != nil {
			return fmt.Errorf("the server's version could not be read: %w", err)
		}
		if err := f.Chmod(os.FileMode(n.Mode)); err != nil {
			return err
		}
		if err := f.Close(); err != nil {
			return err
		}
		fi, err := s.root.Lstat(tmp)
		if err != nil {
			return err
		}
		e = &entry{Kind: "file", Size: fi.Size(), MTime: fi.ModTime().UnixNano(), SHA: sum, ETag: etag, Mode: n.Mode}
	}
	// The download takes time; an edit made meanwhile must not be replaced.
	clear(s.dirs)
	if now, err := s.look(p); err != nil || now != have {
		return errors.New("changed here while the server's version was downloaded; the next sync takes it up")
	}
	if keep {
		cp := s.conflictCopy(p, time.Now())
		if err := s.rename(rel(p), rel(cp)); err != nil {
			return err
		}
		logx.Printf("conflict: %s differs here and on the server; kept the server's version at %s and yours at %s", p, p, cp)
		if err := s.w.RecordConflict(p, cp); err != nil {
			logx.Printf("writing the conflict report failed: %v", err)
		}
	} else if have.Kind != "" && n.Kind == workspace.KindDir {
		if err := s.remove(p); err != nil {
			return err
		}
	}
	// Until the server's version is written, the path must not look deleted to the scan.
	delete(s.manifest, p)
	if n.Kind == workspace.KindDir {
		if err := confine.MkdirAll(s.root, dst); err != nil {
			return err
		}
	} else if err := s.rename(tmp, dst); err != nil {
		return err
	}
	s.manifest[p] = e
	s.byKey[s.key(p)] = p
	if e.Kind == "file" {
		addPath(&s.stats.Downloaded, p)
	}
	return nil
}

// conflictCopy names the copy that keeps the local side of a conflict: "notes.md"
// in the same directory, with a number added when that name is taken.
func (s *Syncer) conflictCopy(p string, at time.Time) string {
	dir, base := path.Split(p)
	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	if stem == "" { // .bashrc
		stem, ext = base, ""
	}
	host, _ := os.Hostname()
	host = strings.TrimSuffix(host, ".local")
	host = strings.Map(func(r rune) rune {
		if r == '/' || r == '\\' || r < ' ' {
			return '-'
		}
		return r
	}, host)
	label := "conflict " + at.Format("2006-01-02 150405")
	if host != "" {
		label = "conflict " + host + " " + at.Format("2006-01-02 150405")
	}
	for i := 1; ; i++ {
		name := fmt.Sprintf("%s (%s)%s", stem, label, ext)
		if i > 1 {
			name = fmt.Sprintf("%s (%s %d)%s", stem, label, i, ext)
		}
		cp := dir + name
		// Any error will do: a name that is too long, for example, fails again when the copy is made.
		if _, err := os.Lstat(s.abs(cp)); err != nil {
			if _, taken := s.byKey[s.key(cp)]; !taken {
				return cp
			}
		}
	}
}

func modeOf(fi os.FileInfo) uint32 {
	if fi.Mode()&0o111 != 0 {
		return 0o755
	}
	return 0o644
}

// scanLocked finds local changes and uploads them through the journal.
func (s *Syncer) scanLocked(ctx context.Context) error {
	clear(s.dirs)
	seen, names := map[string]bool{}, map[string]string{}
	from := map[string]string{}
	s.before, s.read = s.read, map[string]readFile{}
	defer func() {
		s.closeRead(s.before)
		s.before = nil
	}()
	// Names whose version on the server could not be brought here.
	held := map[string]string{}
	for p := range s.problems {
		held[s.key(p)] = p
	}
	sameName := func(p, other string) {
		s.problem(p, fmt.Errorf("the server treats this name and %s as the same; rename one of them", pathkey.Display(other)))
	}
	var overDirs []func() error
	var leftOut map[string]bool
	if s.userRules {
		leftOut = map[string]bool{}
	}
	s.stats.LeftOut = leftOut
	err := filepath.WalkDir(s.dir, func(abs string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if abs == s.dir {
			if err != nil {
				return fmt.Errorf("read the synced directory: %w", cause(err))
			}
			return nil
		}
		skip := func() error {
			if d != nil && d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		r, _ := filepath.Rel(s.dir, abs)
		p := "/" + filepath.ToSlash(r)
		if err != nil {
			if !absent(err) {
				s.problem(p, unreadable(err))
			}
			return skip()
		}
		if isSystem(p) {
			return skip()
		}
		if strings.HasPrefix(d.Name(), tmpPrefix) {
			return nil
		}
		if s.leavesOut(p, d.IsDir()) {
			if leftOut != nil && !defaultRules.Match(p, d.IsDir(), true) {
				if d.IsDir() {
					p += "/"
				}
				leftOut[p] = false
			}
			return skip()
		}
		if file := inICloud(p); file != "" && d.Type().IsRegular() {
			// The pull may have named it as the server writes it, which can be another Unicode form.
			_, named := held[s.key(file)]
			if !s.w.Ignored(file, false, true) {
				from[s.key(file)] = abs
				if e := s.manifest[file]; e != nil && e.Sent != nil {
					fi, _ := d.Info()
					s.wasRead(file, readFile{FileInfo: fi, sha: e.Sent.SHA}) // A write of it that waits holds its content.
				}
			}
			if _, err := s.look(file); !named && errors.Is(err, errInICloud) && !s.w.Ignored(file, false, true) {
				s.problem(file, err)
			}
			return nil
		}
		if pathkey.Validate(p) != nil {
			s.problem(p, errors.New("the server does not accept this name"))
			addPath(&s.stats.Rejected, p)
			return skip()
		}
		seen[p] = true
		if s.blocked(p) {
			return skip()
		}
		if other, ok := held[s.key(p)]; ok {
			// Uploading this one would replace a version that nobody here has seen.
			sameName(p, other)
			return skip()
		}
		if other := s.claim(p, abs, names); other != "" {
			if fi, err := s.lstat(other); err == nil && fi.IsDir() && d.IsDir() {
				// The server keeps the content of both in one folder; only files can collide.
				return nil
			}
			sameName(p, other)
			return skip()
		}
		from[s.key(p)] = abs
		if e := s.manifest[p]; e != nil && (e.Kind == "dir" || e.Sent != nil && e.Sent.Kind == "dir") && !d.IsDir() {
			// A folder became a file or link here. The server takes it when the folder's own paths are deleted there.
			overDirs = append(overDirs, func() error {
				if n, ok := s.w.Info(p); ok && n.Kind == workspace.KindDir {
					if err := s.w.Rmdir(n.Path); err != nil {
						s.problem(p, fmt.Errorf("the server has a folder with this name: %w", err))
						return nil
					}
				}
				return s.scanPath(p, abs, d)
			})
			return nil
		}
		return s.scanPath(p, abs, d)
	})
	if err != nil {
		return err
	}
	s.scanLeftOut(leftOut)
	var gone []string
	for p := range s.manifest {
		if !seen[p] && !s.leavesOut(p, s.manifest[p].Kind == "dir") && !s.blocked(p) {
			gone = append(gone, p)
		}
	}
	// Delete deepest first, one request each: a request removes at most 200 nodes, and a recursive directory delete
	// would fail with subtree_too_large.
	sort.Slice(gone, func(a, b int) bool { return gone[a] > gone[b] })
	gone = notHere(gone, maps.Keys(s.problems), func(p string) bool {
		// A path that cannot be looked at is not a deleted one.
		have, err := s.look(p)
		return err != nil || have.Kind != ""
	})
	// A deletion that is sent again takes the place of the one the server refused.
	again := make(map[string]bool, len(gone))
	for _, p := range gone {
		again[p] = true
	}
	s.w.DropFailures(func(f journal.Failure) bool {
		return f.Op.Kind == journal.OpDelete && again[s.localName(f.Op.Path)]
	})
	for _, p := range gone {
		if err := s.w.RemovePath(p); err != nil {
			s.problem(p, fmt.Errorf("deleting it on the server failed: %w", err))
			continue
		}
		if s.manifest[p].Kind != "dir" {
			addPath(&s.stats.Deleted, p)
		}
		delete(s.manifest, p)
	}
	for _, f := range overDirs {
		if err := f(); err != nil {
			return err
		}
	}
	for p := range s.refused {
		if !seen[p] && !s.blocked(p) {
			delete(s.refused, p)
		}
	}
	maps.DeleteFunc(s.missed, func(p string, _ misses) bool { return !seen[p] })
	maps.DeleteFunc(s.keepOpen, func(k string, _ bool) bool { return from[k] == "" })
	s.dropFailures()
	sc := &scanned{here: s.here, space: s.space, at: s.spaceAt, kind: s.spaceKind, from: from, read: s.read}
	if err := s.dropUnfound(sc); err != nil {
		return err
	}
	s.scan.Store(sc)
	return nil
}

// notHere drops from gone, which has what is in a directory before the directory, the paths that are here and every
// directory around one of them or around one of keep. Deleting a directory on the server takes everything in it along:
// also a version that could not be brought here, and a file that was here when the directory was away for a moment.
func notHere(gone []string, keep iter.Seq[string], here func(string) bool) []string {
	holds := map[string]bool{}
	hold := func(p string) {
		for p != "/" {
			p, _ = pathkey.Split(p)
			holds[p] = true
		}
	}
	for p := range keep {
		hold(p)
	}
	return slices.DeleteFunc(gone, func(p string) bool {
		if holds[p] {
			return true
		}
		if !here(p) {
			return false
		}
		hold(p)
		return true
	})
}

// claim gives the server's name for p to p and returns "". When another local path has that name it returns that path.
// A manifest entry under a name that is gone here, or that is the same file, was renamed and moves along: deleting the
// old name on the server would delete the file.
func (s *Syncer) claim(p, abs string, names map[string]string) string {
	k := s.key(p)
	if other, ok := names[k]; ok {
		return other
	}
	if other, ok := s.byKey[k]; ok && other != p {
		if fi, err := s.lstat(other); !absent(err) {
			mine, merr := os.Lstat(abs)
			if err != nil || merr != nil || !os.SameFile(fi, mine) {
				return other
			}
		}
		s.manifest[p] = s.manifest[other]
		delete(s.manifest, other)
		if r := s.refused[other]; r != nil {
			s.refused[p] = r
			delete(s.refused, other)
		}
	}
	names[k], s.byKey[k] = p, p
	return ""
}

// dropFailures takes out of drain's report the refused writes that were sent again since or are no longer wanted. A
// refused deletion is one of these after the run that named it: by now the pull has brought the file back.
func (s *Syncer) dropFailures() {
	var back []string
	s.w.DropFailures(func(f journal.Failure) bool {
		p := s.localName(f.Op.Path)
		if e := s.manifest[p]; e != nil && e.Sent != nil {
			return f.Op.Seq < e.Sent.Seq
		}
		if f.Op.Kind == journal.OpDelete {
			if !s.earlier[f.Op.Seq] || s.blocked(p) {
				return false
			}
			if s.manifest[p] != nil {
				back = append(back, p)
			}
			return true
		}
		_, refused := s.refused[p]
		return !refused && f.Op.Kind != journal.OpRename
	})
	if len(back) > 0 {
		logx.Printf("the server refused to delete these in an earlier run, so they are in this directory again: %s", names(back))
	}
}

// names lists paths for a message, the first maxNames of them.
func names(paths []string) string {
	sort.Strings(paths)
	more := ""
	if n := len(paths) - maxNames; n > 0 {
		paths, more = paths[:maxNames], fmt.Sprintf(" and %d more", n)
	}
	shown := make([]string, len(paths))
	for i, p := range paths {
		shown[i] = pathkey.Display(p)
	}
	return strings.Join(shown, ", ") + more
}

func isSystem(p string) bool {
	first, _, _ := strings.Cut(strings.TrimPrefix(p, "/"), "/")
	return pathkey.Key(first) == ".mirabase"
}

// scanPath runs scanOne; a path that fails does not stop the others.
func (s *Syncer) scanPath(p, abs string, d fs.DirEntry) error {
	err := s.scanOne(p, abs, d)
	if err == nil {
		return nil
	}
	if have, lerr := s.look(p); lerr == nil && have.Kind == "" {
		return nil // deleted since the directory was listed
	}
	s.problem(p, err)
	return nil
}

// refusedAlready reports whether the server refused exactly this state a moment ago.
func (s *Syncer) refusedAlready(p string, same func(e *entry) bool) bool {
	r := s.refused[p]
	return r != nil && !s.retry && time.Since(r.at) < refusedRetry && same(r.entry)
}

// queued records what was handed to the workspace: seq 0 means the server has it already.
func (s *Syncer) queued(p string, next *entry, seq uint64) {
	delete(s.refused, p)
	if seq == 0 {
		n, _ := s.w.Info(p)
		next.ETag = n.ETag
		s.manifest[p] = next
		return
	}
	next.Seq = seq
	e := s.manifest[p]
	if e == nil {
		e = &entry{}
		s.manifest[p] = e
	}
	if e.Kind == "dir" || e.Kind != "" && next.Kind != "file" {
		e.Gone = true // Only a file replaces a file or a link without a deletion.
	}
	e.Sent = next
}

func (s *Syncer) scanOne(p, abs string, d fs.DirEntry) error {
	e := s.manifest[p]
	if e != nil && e.Sent != nil {
		e = e.Sent
	}
	switch {
	case d.IsDir():
		if e != nil && e.Kind == "dir" || s.refusedAlready(p, func(r *entry) bool { return r.Kind == "dir" }) {
			return nil
		}
		if n, ok := s.w.Info(p); ok && n.Kind != workspace.KindDir {
			if err := s.w.RemovePath(p); err != nil {
				return err
			}
		}
		seq, err := s.w.PutDir(p)
		if err != nil {
			return err
		}
		s.queued(p, &entry{Kind: "dir"}, seq)
	case d.Type()&os.ModeSymlink != 0:
		t, err := os.Readlink(abs)
		if err != nil {
			return unreadable(err)
		}
		same := func(e *entry) bool { return e.Kind == "symlink" && e.Target == t }
		if e != nil && same(e) || s.refusedAlready(p, same) {
			return nil
		}
		seq, err := s.w.PutSymlink(p, t)
		if err != nil {
			return err
		}
		s.queued(p, &entry{Kind: "symlink", Target: t}, seq)
		if seq == 0 {
			addPath(&s.stats.Unchanged, p)
		} else {
			addPath(&s.stats.Uploaded, p)
		}
	case d.Type().IsRegular():
		fi, err := d.Info()
		if err != nil {
			return unreadable(err)
		}
		mode, size, mtime := modeOf(fi), fi.Size(), fi.ModTime().UnixNano()
		untouched := func(e *entry) bool {
			return e.Kind == "file" && e.Size == size && e.MTime == mtime && e.Mode == mode && time.Since(fi.ModTime()) > 2*time.Second
		}
		keep := s.keepOpen[s.key(p)]
		if e != nil && untouched(e) && (!keep || e.Seq == 0) {
			delete(s.keepOpen, s.key(p)) // Nothing of it waits.
			s.wasRead(p, readFile{FileInfo: fi, sha: e.SHA})
			addPath(&s.stats.Unchanged, p)
			return nil
		}
		if s.refusedAlready(p, untouched) {
			return nil
		}
		f, err := s.root.Open(rel(p))
		if err != nil {
			return unreadable(err)
		}
		defer func() {
			if s.read[s.key(p)].open != f {
				f.Close()
			}
		}()
		// A folder above can have been a link for a moment, so what is open need not be the file that was listed.
		if fi, err = f.Stat(); err != nil {
			return unreadable(err)
		}
		mode, size, mtime = modeOf(fi), fi.Size(), fi.ModTime().UnixNano()
		read := readFile{FileInfo: fi}
		if keep {
			if there, ok := inPlace(s.dir, abs); ok && os.SameFile(there, fi) {
				read.open = f
			}
		}
		sum, err := hash(f)
		if err != nil {
			return unreadable(err)
		}
		// Content that was written since then can be from a place that the rules leave out.
		untouchedSince := func() bool {
			now, err := f.Stat()
			return err == nil && now.Size() == size && now.ModTime().UnixNano() == mtime
		}
		if read.sha = sum; !untouchedSince() {
			read.open = nil
		}
		s.wasRead(p, read)
		same := func(e *entry) bool { return e.Kind == "file" && e.SHA == sum && e.Mode == mode }
		if e != nil && same(e) {
			e.Size, e.MTime = size, mtime
			addPath(&s.stats.Unchanged, p)
			return nil
		}
		if s.refusedAlready(p, same) {
			r := s.refused[p]
			r.Size, r.MTime = size, mtime
			return nil
		}
		// The file is read again when it is journalled; the sha is that of the content written to the object.
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return unreadable(err)
		}
		seq, err := s.w.PutFromFile(p, f, mode)
		if err != nil {
			return err
		}
		if n, ok := s.w.Info(p); ok && n.SHA != "" {
			// The file can have been written to between the two reads.
			read = s.read[s.key(p)]
			if read.sha = n.SHA; n.SHA != sum || !untouchedSince() {
				read.open = nil
			}
			s.read[s.key(p)] = read
		}
		// PutFromFile queues nothing when the branch already has this content and mode (a first sync of a directory
		// that matches the branch): that counts as unchanged, not as an upload.
		if seq == 0 {
			addPath(&s.stats.Unchanged, p)
		} else {
			addPath(&s.stats.Uploaded, p)
		}
		s.queued(p, &entry{Kind: "file", Size: size, MTime: mtime, SHA: sum, Mode: mode}, seq)
	}
	return nil
}

func unreadable(err error) error { return fmt.Errorf("cannot be read: %w", cause(err)) }

// WriteMemory writes the read-only memory to .mirabase/memory/MEMORY.md. A local edit is overwritten, with a notice.
func (s *Syncer) WriteMemory(ctx context.Context) {
	if err := s.writeMemory(s.w.MemoryBytes(ctx)); err != nil {
		logx.Printf("writing MEMORY.md failed: %v", err)
	}
}

func (s *Syncer) writeMemory(want []byte) error {
	root, err := os.OpenRoot(s.dir)
	if err != nil {
		return err
	}
	defer root.Close()
	p := rel(workspace.MemoryPath)
	if err := confine.MkdirAll(root, path.Dir(p)); err != nil {
		return err
	}
	if fi, err := root.Lstat(p); err == nil && fi.Mode().IsRegular() {
		if have, err := root.ReadFile(p); err == nil && bytes.Equal(have, want) {
			return nil
		}
		logx.Printf("%s is a read-only view; local changes are not uploaded", workspace.MemoryPath)
	}
	if err := root.Remove(p); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	f, err := root.OpenFile(p, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o444)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.Write(want)
	return err
}

func (s *Syncer) watchDirs() {
	if s.watcher == nil {
		return
	}
	filepath.WalkDir(s.dir, func(abs string, d fs.DirEntry, err error) error {
		if err != nil || !d.IsDir() {
			return nil
		}
		rel, _ := filepath.Rel(s.dir, abs)
		if rel != "." {
			p := "/" + filepath.ToSlash(rel)
			if isSystem(p) || s.w.Ignored(p, true, true) {
				return filepath.SkipDir
			}
		}
		s.watcher.Add(abs)
		return nil
	})
}

// Run watches local changes and applies remote ones until ctx is cancelled. Without inotify it scans on a timer.
func (s *Syncer) Run(ctx context.Context) error {
	s.mu.Lock()
	s.watching = true
	s.mu.Unlock()
	if wt, err := fsnotify.NewWatcher(); err == nil {
		s.watcher = wt
		defer wt.Close()
		s.watchDirs()
	} else {
		logx.Printf("file watching is unavailable, scanning every 2 seconds instead: %v", err)
	}
	var events <-chan fsnotify.Event
	if s.watcher != nil {
		events = s.watcher.Events
	}
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	memTick := time.NewTicker(time.Minute)
	defer memTick.Stop()
	var debounce <-chan time.Time
	s.WriteMemory(ctx)
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-events:
			if debounce == nil {
				debounce = time.After(200 * time.Millisecond)
			}
			continue
		case <-debounce:
			debounce = nil
		case <-tick.C:
		case <-s.wake:
		case <-memTick.C:
			s.WriteMemory(ctx)
		}
		if err := s.Cycle(ctx); err != nil && !errors.Is(err, context.Canceled) {
			logx.Printf("sync cycle failed: %v", err)
		}
		s.watchDirs()
	}
}
