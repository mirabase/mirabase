package syncer

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/ignore"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/logx"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
)

const rulesPath = "/" + ignore.FileName

// RulesFile keeps what sync remembers of the rules in the state directory.
const RulesFile = "rules.json"

// rulesState is what a run has to know of earlier ones. The rules themselves are in the directory and in the Space.
type rulesState struct {
	// Last is the text the file here had last, nil without one. A file that is missing is put back from it.
	Last *string `json:"last"`
	// Base is the hash of the Space's text when it was last the same as the one here, or was named as different.
	Base string `json:"base"`
	// Asked is the hash of the text here that was named as different from Base. Any other text here is an edit since.
	Asked string `json:"asked"`
}

// scanned is what the last scan went by. The uploader compares it with the directory before it sends anything.
type scanned struct {
	here, space *string
	// at is the value of Syncer.changes when space was read.
	at   uint64
	kind workspace.Kind // of what the Space has under the name of the rules file
	// from maps the comparison key of each path the scan found, and no rule leaves out, to the file here.
	from map[string]string
	// read has, for the same keys, the file that the scan read and the hash of its content.
	read map[string]readFile
	// again means that a file changed while the scan read it, so that nothing of it waits, and that another scan is due.
	again bool
	// rounds counts the scans just before this one that had again set.
	rounds int
}

// readFile is a file as a scan read it.
type readFile struct {
	fs.FileInfo
	sha string
	// open is the file itself, for one that was in its place when it was opened and had been replaced once before.
	open *os.File
	// sending is an earlier content of the file that is being sent.
	sending *readFile
}

// is reports whether the content sha was read from the file that is now in the same place, or from one that this file
// has replaced. A file that is gone was not moved to where the rules leave it out.
func (r *readFile) is(now fs.FileInfo, sha string) bool {
	if r.sha != sha {
		return false
	}
	if os.SameFile(r.FileInfo, now) {
		return true
	}
	if r.open == nil {
		return false
	}
	fi, err := r.open.Stat()
	if err != nil {
		return false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	return ok && st.Nlink == 0
}

const (
	// maxOpen limits the files that stay open after a scan.
	maxOpen = 64
	// maxMissed is how often a file may change between the scan and its upload before it is named as not synced, and
	// missedPause how long sync then leaves it alone.
	maxMissed   = 10
	missedPause = 10 * time.Second
)

// misses counts how often a file changed before what a scan had read of it could be sent.
type misses struct {
	n  int
	at time.Time // of the last one
}

func (m misses) gaveUp() bool { return m.n >= maxMissed && time.Since(m.at) < missedPause }

// miss counts a change of p, which has the comparison key k.
func (s *Syncer) miss(p, k string) {
	s.replaced(k)
	m := s.missed[p]
	if m.gaveUp() {
		return
	}
	if m.n >= maxMissed {
		m.n = 0
	}
	s.missed[p] = misses{m.n + 1, time.Now()}
}

// replaced makes the next scan keep the file at the comparison key k open. A program can replace a file faster than a
// scan and a request follow each other, and its content can then still be sent.
func (s *Syncer) replaced(k string) {
	if len(s.keepOpen) < maxOpen {
		s.keepOpen[k] = true
	}
}

// wasRead records what the scan read of p.
func (s *Syncer) wasRead(p string, r readFile) {
	k := s.key(p)
	if old, ok := s.before[k]; ok && old.sha != r.sha {
		if sha := s.w.Sending(p); sha == old.sha {
			old.sending = nil
			r.sending = &old
		} else if old.sending != nil && sha == old.sending.sha {
			r.sending = old.sending
		}
	}
	s.read[k] = r
}

// closeRead closes the files of an earlier scan, except those that the last one still goes by.
func (s *Syncer) closeRead(before map[string]readFile) {
	for k, r := range before {
		now := s.read[k]
		for _, f := range []*readFile{&r, r.sending} {
			if f != nil && f.open != nil && f.open != now.open && (now.sending == nil || f.open != now.sending.open) {
				f.open.Close()
			}
		}
	}
}

func (s *Syncer) isRules(p string) bool { return s.key(p) == rulesPath }

func same(a, b *string) bool { return a == nil && b == nil || a != nil && b != nil && *a == *b }

func text(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func hashOf(p *string) string {
	if p == nil {
		return "none"
	}
	h := sha256.Sum256([]byte(*p))
	return hex.EncodeToString(h[:])
}

// readRules returns the text of the rules file of dir and its name there, nil without one. The rules must be in one
// regular UTF-8 file. Anything else means that they are not known.
func readRules(dir string) (*string, string, error) {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return nil, "", fmt.Errorf("read the synced directory: %w", cause(err))
	}
	name := ""
	for _, d := range ents {
		if pathkey.Key(inICloud("/"+d.Name())) == rulesPath {
			return nil, "", fmt.Errorf("%s is in iCloud and not on this disk; download it in Finder, where Cmd+Shift+. shows it, then sync again", ignore.FileName)
		}
		if pathkey.Key("/"+d.Name()) != rulesPath {
			continue
		}
		if name != "" {
			return nil, "", fmt.Errorf("%s and %s are both here, and the server treats them as one file; put the rules in one of them and delete the other", pathkey.Display(name), pathkey.Display(d.Name()))
		}
		name = d.Name()
		switch {
		case d.Type()&fs.ModeSymlink != 0:
			return nil, "", linkedRules(dir, name)
		case !d.Type().IsRegular():
			return nil, "", fmt.Errorf("%s is not a file, so there are no rules to read; rename it", name)
		}
	}
	if name == "" {
		return nil, ignore.FileName, nil
	}
	b, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		return nil, "", fmt.Errorf("read %s: %w", name, cause(err))
	}
	t := string(b)
	if err := ignore.Check(t); err != nil {
		return nil, "", fmt.Errorf("%s: %w", name, err)
	}
	return &t, name, nil
}

// linkedRules says how to put a file in the place of a link.
func linkedRules(dir, name string) error {
	if fi, err := os.Stat(filepath.Join(dir, name)); err != nil || !fi.Mode().IsRegular() {
		return fmt.Errorf("%s is a link that leads to no file, so there are no rules to read; delete the link and write the rules in a new file with this name", name)
	}
	tmp := ignore.FileName + ".tmp" // left out by default
	return fmt.Errorf("%s is a link, and rules are read from a file only. This puts a copy of the rules in its place: cd %s && cp -L %s %s && mv -f %s %s",
		name, pathkey.ShellQuote(dir), pathkey.ShellQuote(name), tmp, tmp, pathkey.ShellQuote(name))
}

// emptyFor is how long a rules file has to be empty before it counts: an editor can empty a file before it writes it.
const emptyFor = 2 * time.Second

// rulesOf returns the rules here. Only a saved text ends rules: a file that is missing is put back.
func (s *Syncer) rulesOf(ctx context.Context) (*string, string, error) {
	here, name, err := readRules(s.dir)
	if err != nil {
		return nil, "", err
	}
	last := s.rules.Last
	if text(last) == "" {
		return here, name, nil
	}
	if here != nil && *here == "" {
		if fi, err := os.Stat(filepath.Join(s.dir, name)); err == nil && time.Since(fi.ModTime()) < emptyFor {
			select {
			case <-ctx.Done():
				return nil, "", ctx.Err()
			case <-time.After(emptyFor):
			}
			if here, name, err = readRules(s.dir); err != nil {
				return nil, "", err
			}
		}
	}
	if here != nil {
		return here, name, nil
	}
	if err := s.writeRules("/"+name, *last, nil, false); err != nil {
		return nil, "", fmt.Errorf("%s is missing here and could not be put back: %w", name, cause(err))
	}
	logx.Printf("%s was missing here and is back with its last text. To end its rules, save it empty", name)
	return last, name, nil
}

// loadRules reads what is kept of the rules, and the hash that an older version kept of the Space's text.
func (s *Syncer) loadRules() {
	if b, err := os.ReadFile(filepath.Join(s.stateDir, RulesFile)); err == nil && json.Unmarshal(b, &s.rules) == nil {
		return
	}
	for p, e := range s.manifest {
		if s.isRules(p) {
			if s.rules.Base = e.SHA; e.Sent != nil {
				s.rules.Base = e.Sent.SHA // It counts only if the Space has it.
			}
		}
	}
}

func (s *Syncer) keepRules(next rulesState) error {
	if same(next.Last, s.rules.Last) && next.Base == s.rules.Base && next.Asked == s.rules.Asked {
		return nil
	}
	b, err := json.Marshal(next)
	if err != nil {
		return err
	}
	p := filepath.Join(s.stateDir, RulesFile)
	if err := os.WriteFile(p+".tmp", b, 0o600); err != nil {
		return err
	}
	if err := os.Rename(p+".tmp", p); err != nil {
		return err
	}
	s.rules = next
	return nil
}

// readSpace reads the Space's rules from the server itself: the tree here shows a write that still waits instead.
func (s *Syncer) readSpace(ctx context.Context, here *string) error {
	at := s.changes.Load()
	if s.spaceAt == at {
		return nil
	}
	b, kind, err := s.w.ReadRemote(ctx, rulesPath, text(here), text(s.rules.Last))
	if err != nil {
		if err = fmt.Errorf("nothing is synced, because %s could not be read from the Space: %w", ignore.FileName, err); api.Retryable(err) {
			err = workspace.NoAnswer{Err: err}
		}
		return err
	}
	s.space, s.spaceKind, s.spaceAt = nil, kind, at
	if kind == workspace.KindFile {
		t := string(b)
		s.space = &t
	}
	return nil
}

// verdict is what a comparison of the rules here with those of the Space comes to.
type verdict int

const (
	upload verdict = iota // The file here goes to the Space, if it is not there already.
	take                  // The Space's text replaces the file here.
	hold                  // Both stay, and the run names it.
)

// judge decides between the two texts. Rules here end only by an edit here.
func judge(here, space *string, st rulesState) verdict {
	readable := ignore.Check(text(space)) == nil
	covers := readable && ignore.Covers(text(space), text(here))
	switch {
	case space == nil || same(here, space):
		return upload
	case here == nil && *space == "" && st.Last != nil:
		return upload // The empty file here was deleted, so the one in the Space goes too.
	case here != nil && hashOf(space) == st.Base && hashOf(here) != st.Asked:
		return upload
	case covers:
		return take
	}
	return hold
}

// pullRules brings the rules here and in the Space together before anything else is synced. What either text leaves out
// stays out, until the Space has the text of the file here.
func (s *Syncer) pullRules(ctx context.Context) error {
	here, name, err := s.rulesOf(ctx)
	if err != nil {
		return err
	}
	if err := s.readSpace(ctx, here); err != nil {
		return err
	}
	p := "/" + name
	delete(s.problems, p)
	switch {
	case s.space != nil || s.spaceKind == workspace.KindNone:
	case here == nil:
		return fmt.Errorf("nothing is synced, because the Space has a %s named %s, which holds no rules; save a file %s here, if only an empty one", kindName(s.spaceKind), ignore.FileName, ignore.FileName)
	case s.spaceKind == workspace.KindDir:
		s.problem(p, errors.New("the Space has a folder with this name; rename or delete it there. The rules here hold"))
	}
	next := s.rules
	if s.savedHere(p) {
		next.Base, next.Asked = hashOf(s.space), ""
	}
	v := judge(here, s.space, next)
	if v == take {
		if err := s.writeRules(p, *s.space, here, here != nil && hashOf(here) != s.rules.Base); err != nil {
			return fmt.Errorf("nothing is synced, because %s could not be brought here from the Space: %w", ignore.FileName, cause(err))
		}
		addPath(&s.stats.Downloaded, p)
		here = s.space
	}
	if v == hold {
		next.Base, next.Asked = hashOf(s.space), hashOf(here)
	} else if same(here, s.space) {
		next.Base, next.Asked = hashOf(s.space), ""
	}
	if here != nil || s.space == nil {
		next.Last = here // An empty file that was deleted here counts until the Space has none either.
	}
	if err := s.keepRules(next); err != nil {
		return fmt.Errorf("nothing is synced, because the rules could not be kept: %w", cause(err))
	}
	if err := s.rulesEntry(p, v); err != nil {
		return err
	}
	var also []string
	if s.space != nil && !same(here, s.space) {
		if err := ignore.Check(*s.space); err != nil {
			if v == hold {
				return fmt.Errorf("nothing is synced: %s in the Space: %w there, or change the file here, which then replaces it", ignore.FileName, err)
			}
		} else {
			also = []string{*s.space}
		}
	}
	if v == hold {
		s.problem(p, differ(here, *s.space, s.dir))
	}
	s.here, s.userRules = here, text(here) != "" || also != nil
	s.ownRules = ignore.New(text(here))
	return s.w.LoadIgnore(text(here), also...)
}

// savedHere reports whether the Space's text is one that the file here had: the last one, or one that was on its way
// when the file was saved again.
func (s *Syncer) savedHere(p string) bool {
	if s.space == nil {
		return false
	}
	e := s.manifest[p]
	return same(s.space, s.rules.Last) || e != nil && e.Sent != nil && s.w.LastAccepted(p) == hashOf(s.space)
}

func kindName(k workspace.Kind) string {
	if k == workspace.KindDir {
		return "folder"
	}
	return "link"
}

// rulesEntry makes the manifest entry of the rules file what the Space has, so that the scan uploads any other text.
func (s *Syncer) rulesEntry(p string, v verdict) error {
	e := s.manifest[p]
	if e != nil && e.Sent != nil {
		if v == upload && s.w.Pending(p) {
			return nil
		}
		// The write was for another text of the Space, or has reached it.
		if _, err := s.w.CancelQueued(func(op *journal.Op) bool { return s.key(op.Path) == rulesPath }); err != nil {
			return err
		}
	}
	delete(s.manifest, p)
	if s.space == nil {
		delete(s.byKey, rulesPath)
		return nil
	}
	s.manifest[p], s.byKey[rulesPath] = &entry{Kind: "file", SHA: hashOf(s.space), Size: -1, Mode: 0o644}, p
	if fi, err := os.Lstat(s.abs(p)); err == nil {
		s.manifest[p].Mode = modeOf(fi)
	}
	return nil
}

// writeRules puts next in the place of here, the text of the rules file p or nil without one. With keep, here stays in a
// conflict copy. A run that is killed or a full disk leaves the file as it was, and never an empty one.
func (s *Syncer) writeRules(p, next string, here *string, keep bool) error {
	tmp := tmpPrefix + rand.Text()
	defer s.root.Remove(tmp)
	if err := s.writeNew(tmp, next); err != nil {
		return err
	}
	if keep {
		cp := s.conflictCopy(p, time.Now())
		if err := s.writeNew(rel(cp), *here); err != nil {
			return err
		}
		logx.Printf("conflict: %s differs here and on the server; kept the server's version at %s and yours at %s", p, p, cp)
		if err := s.w.RecordConflict(p, cp); err != nil {
			logx.Printf("writing the conflict report failed: %v", err)
		}
	}
	if now, _, err := readRules(s.dir); err != nil || !same(now, here) {
		return errors.New("it was changed here meanwhile; the next sync takes it up")
	}
	return s.root.Rename(tmp, rel(p))
}

// writeNew writes a file that is not there yet.
func (s *Syncer) writeNew(name, text string) error {
	f, err := s.root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	_, err = f.WriteString(text)
	return errors.Join(err, f.Close())
}

// differ says what the Space's text does not leave out, and what to do.
func differ(here *string, space, dir string) error {
	missing, added := ignore.Diff(space, text(here))
	var parts []string
	if len(missing) > 0 {
		parts = append(parts, "without "+names(missing))
	}
	if len(added) > 0 {
		parts = append(parts, "with "+names(added))
	}
	if parts == nil {
		parts = []string{"with the same rules in another order"}
	}
	how := "the one in the Space differs: " + strings.Join(parts, " and ") + ". What either one leaves out is not synced"
	if here == nil {
		how += ". There is none here: save one with the rules you want, and it replaces the one in the Space"
		lines := strings.Split(strings.TrimSuffix(space, "\n"), "\n")
		for i, l := range lines {
			if pathkey.Display(l) != l {
				return errors.New(how) // Not something to paste.
			}
			lines[i] = pathkey.ShellQuote(l)
		}
		tmp := ignore.FileName + ".tmp"
		return fmt.Errorf(`%s. This command takes them over: cd %s && printf '%%s\n' %s > %s && mv -f %s %s`,
			how, pathkey.ShellQuote(dir), strings.Join(lines, " "), tmp, tmp, ignore.FileName)
	}
	both := ""
	if add := strings.Join(added, "\n"); add != "" && !strings.Contains("\n"+space+"\n"+*here, "\n!") {
		both = ". To keep both, add to the file here: " + names(added)
	}
	return fmt.Errorf("%s%s. Any change of the file here makes it replace the one in the Space, and what only that one leaves out is then uploaded", how, both)
}

// Stale reports whether the directory or the Space is no longer what the last scan went by, for the paths of ops.
func (s *Syncer) Stale(ops []*journal.Op) bool {
	sc := s.scan.Load()
	if sc == nil || sc.at != s.changes.Load() || sc.again && len(ops) == 0 {
		return true
	}
	if here, _, err := readRules(s.dir); err != nil || !same(here, sc.here) {
		return true
	}
	for _, op := range ops {
		if !sc.holds(s.dir, op) {
			return true
		}
	}
	return false
}

// holds reports whether what op writes is still where the scan of dir found it, not by way of a link.
func (sc *scanned) holds(dir string, op *journal.Op) bool {
	if op.Kind == journal.OpDelete {
		return true
	}
	abs := sc.from[pathkey.Key(op.Path)]
	if abs == "" {
		return false
	}
	fi, ok := inPlace(dir, abs)
	if !ok {
		return false
	}
	switch op.Kind {
	case journal.OpPut:
		read, ok := sc.read[pathkey.Key(op.Path)]
		return ok && fi.Mode().IsRegular() && (read.is(fi, op.SHA256) || read.sending != nil && read.sending.is(fi, op.SHA256))
	case journal.OpMkdir:
		return fi.IsDir()
	case journal.OpSymlink:
		return fi.Mode()&os.ModeSymlink != 0
	}
	return true
}

// inPlace looks at abs, a path below dir, and reports whether it is there without a link above it.
func inPlace(dir, abs string) (fs.FileInfo, bool) {
	folders := func() bool {
		for p := filepath.Dir(abs); p != dir; p = filepath.Dir(p) {
			if fi, err := os.Lstat(p); err != nil || !fi.IsDir() {
				return false
			}
		}
		return true
	}
	if !folders() {
		return nil, false
	}
	fi, err := os.Lstat(abs)
	return fi, err == nil && folders() // One can have become a link just before the look at the file.
}

// Rescan runs a cycle when the last one no longer holds.
func (s *Syncer) Rescan(ctx context.Context, ops []*journal.Op) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(ops) > 0 {
		// The scan that this one waited for can have taken them back. Another one would only forget what that one named.
		if ops = s.w.Queued(ops); len(ops) == 0 {
			return nil
		}
	}
	if sc := s.scan.Load(); sc != nil {
		if err := s.readSpace(ctx, s.here); err != nil {
			return err
		}
		if same(s.space, sc.space) && s.spaceKind == sc.kind {
			next := *sc
			next.at = s.spaceAt
			s.scan.Store(&next)
		}
		if !s.Stale(ops) {
			return nil
		}
		for _, op := range ops {
			if op.Kind == journal.OpPut && !sc.holds(s.dir, op) {
				s.miss(s.localName(op.Path), s.key(op.Path))
			}
		}
	}
	for {
		err := s.runLocked(ctx)
		if err != nil || len(ops) > 0 || s.w.PendingCount() > 0 || !s.scan.Load().again {
			return err
		}
	}
}

// dropUnfound takes back the waiting writes of what the scan did not find in the directory, or found left out, and the
// waiting deletions of what it found unchanged. These are from a run that was killed while the files were away.
func (s *Syncer) dropUnfound(sc *scanned) error {
	dropped, err := s.w.CancelQueued(func(op *journal.Op) bool {
		if op.Kind == journal.OpDelete && sc.from[s.key(op.Path)] != "" {
			e := s.manifest[s.localName(op.Path)]
			return e != nil && (e.Sent == nil || e.Sent.Seq < op.Seq)
		}
		return !sc.holds(s.dir, op) || op.Kind == journal.OpPut && s.missed[s.localName(op.Path)].gaveUp()
	})
	if last := s.scan.Load(); last != nil && last.again {
		sc.rounds = last.rounds + 1
	}
	for _, op := range dropped {
		p := s.localName(op.Path)
		delete(s.stats.Uploaded, p)
		k := s.key(op.Path)
		e := s.manifest[p]
		mine := e != nil && e.Sent != nil && e.Sent.Seq <= op.Seq
		inSpace := e != nil && e.Kind != ""
		if mine {
			// After a deletion was queued, what is here now is new, even if it is what the entry describes.
			if e.Sent = nil; e.Kind == "" || e.Gone {
				delete(s.manifest, p)
			}
		}
		found := mine
		if op.Kind == journal.OpPut {
			_, found = sc.read[k]
		}
		if sc.from[k] == "" || op.Kind == journal.OpDelete || !found {
			continue
		}
		// It was there, and is something else by now, or gone, which the next scan finds out.
		s.miss(p, k)
		_, lerr := os.Lstat(sc.from[k])
		switch {
		case sc.rounds > 0 && !inSpace && s.missed[p].n == 1 && absent(lerr):
			// A file that was here for a moment. One more scan has looked for it under another name.
		case s.missed[p].gaveUp():
			s.problem(p, errors.New("another program changed it each time it was read; sync again when it is done"))
		case sc.rounds >= maxMissed:
			s.problem(p, errors.New("it changed while it was read, and other files here did before; sync again when no program changes them"))
		default:
			sc.again = true
		}
	}
	return err
}

// scanLeftOut adds what the server has of the paths that the rules leave out.
func (s *Syncer) scanLeftOut(leftOut map[string]bool) {
	if leftOut == nil {
		return
	}
	here := make(map[string]string, len(leftOut))
	for p := range leftOut {
		here[s.key(p)] = p
	}
	// The highest folder that is left out, for each folder in one.
	above := map[string]string{"/": ""}
	for _, n := range s.w.Snapshot() {
		p, isDir := s.localName(n.Path), n.Kind == workspace.KindDir
		dir, _ := pathkey.Split(n.Path)
		top := above[dir]
		if top == "" && s.leavesOut(p, isDir) {
			top = p
			if isDir {
				top += "/"
			}
		}
		if isDir {
			above[n.Path] = top
			continue // An empty folder says nothing that has to be removed.
		}
		if top == "" || n.Local || defaultRules.Match(top, false, true) {
			continue
		}
		k := s.key(top)
		if have, ok := here[k]; ok {
			top = have
		}
		here[k] = top
		leftOut[top] = true
	}
}

// leavesOut reports whether the rules leave p out. Only the file here can leave itself out: the Space's text must not
// stop the file that is to replace it.
func (s *Syncer) leavesOut(p string, isDir bool) bool {
	if s.isRules(p) {
		return s.ownRules.Match(p, isDir, true)
	}
	return s.w.Ignored(p, isDir, true)
}
