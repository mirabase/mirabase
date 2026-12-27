package syncer_test

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
)

const writesMatch = "PUT /v2/spaces|POST /v2/spaces/s/files/batch|POST /v2/spaces/s/tree|POST /v2/uploads|POST /v2/spaces/s/uploads"

// queued runs a sync whose writes do not get through, so that they wait for the next run.
func (r *rig) queued(t *testing.T) {
	t.Helper()
	r.refuse(t, 503, "unavailable", writesMatch, -1)
	w, _ := r.start(t)
	time.Sleep(300 * time.Millisecond)
	if w.PendingCount() == 0 {
		t.Fatal("nothing waits")
	}
	w.Close()
	r.refuse(t, 503, "unavailable", writesMatch, 0)
}

func (r *rig) gone(t *testing.T, files ...string) {
	t.Helper()
	for _, p := range files {
		if _, ok := r.remote(t, p); ok {
			t.Errorf("%s was uploaded", p)
		}
	}
}

func (r *rig) there(t *testing.T, files ...string) {
	t.Helper()
	for _, p := range files {
		if _, ok := r.remote(t, p); !ok {
			t.Errorf("%s was not uploaded", p)
		}
	}
}

func TestRulesThatLeaveThemselvesOut(t *testing.T) {
	for _, self := range []string{".*", "*", ".mirabaseignore", "/.mirabaseignore"} {
		t.Run("here "+self, func(t *testing.T) {
			r := newRig(t)
			r.rules(t, self+"\n")
			r.once(t)
			r.putRemote(t, rulesFile, self+"\nJournal/\n")
			write(t, filepath.Join(r.dir, "Journal", "j.md"), "x")
			r.once(t)
			r.once(t)
			r.gone(t, "/Journal/j.md")
		})
		t.Run("space "+self, func(t *testing.T) {
			r := newRig(t)
			r.rules(t, "Journal/\n")
			write(t, filepath.Join(r.dir, "Journal", "j.md"), "x")
			r.once(t)
			r.putRemote(t, rulesFile, self+"\nPrivate/\n")
			write(t, filepath.Join(r.dir, "Private", "p.md"), "x")
			for range 3 {
				r.held(t, rulesFile, "/Private/p.md", "/Journal/j.md")
			}
			r.rules(t, "Journal/\nPrivate/\n")
			r.held(t, "", "/Private/p.md", "/Journal/j.md")
			if got, _ := r.remote(t, rulesFile); got != "Journal/\nPrivate/\n" {
				t.Errorf("Space has %q", got)
			}
		})
	}
}

func TestMissingRulesComeBack(t *testing.T) {
	r := newRig(t)
	r.rules(t, "Journal/\n")
	write(t, filepath.Join(r.dir, "Journal", "j.md"), "x")
	r.once(t)
	os.Remove(filepath.Join(r.dir, rulesFile))
	r.held(t, "", "/Journal/j.md")
	if got := read(t, filepath.Join(r.dir, rulesFile)); got != "Journal/\n" {
		t.Errorf("here %q", got)
	}
	// An empty file ends the rules.
	r.rules(t, "")
	r.held(t, "")
	r.there(t, "/Journal/j.md")
	if got, _ := r.remote(t, rulesFile); got != "" {
		t.Errorf("space %q", got)
	}
}

func TestWaitingWritesGoByTheRulesNow(t *testing.T) {
	t.Run("rule in the Space", func(t *testing.T) {
		r := newRig(t)
		r.rules(t, "x/\n")
		r.once(t)
		write(t, filepath.Join(r.dir, "Journal", "j.md"), "x")
		write(t, filepath.Join(r.dir, "ok.md"), "x")
		r.queued(t)
		r.putRemote(t, rulesFile, "x/\nJournal/\n")
		r.held(t, "", "/Journal/j.md")
		r.there(t, "/ok.md")
	})
	t.Run("full-width", func(t *testing.T) {
		r := newRig(t)
		r.putRemote(t, "/日记(私)/old.md", "old")
		r.rules(t, "x/\n")
		write(t, filepath.Join(r.dir, "日记（私）", "secret.md"), "x")
		r.queued(t)
		r.rules(t, "日记（私）/\n")
		r.once(t)
		r.gone(t, "/日记(私)/secret.md", "/日记（私）/secret.md")
	})
	t.Run("link at the old place", func(t *testing.T) {
		r := newRig(t)
		r.rules(t, "Private/\n")
		r.once(t)
		write(t, filepath.Join(r.dir, "drafts", "d.md"), "x")
		r.queued(t)
		os.Mkdir(filepath.Join(r.dir, "Private"), 0o755)
		if err := os.Rename(filepath.Join(r.dir, "drafts"), filepath.Join(r.dir, "Private", "drafts")); err != nil {
			t.Fatal(err)
		}
		os.Symlink("Private/drafts", filepath.Join(r.dir, "drafts"))
		r.once(t)
		r.gone(t, "/drafts/d.md", "/Private/drafts/d.md")
	})
	t.Run("unreadable rules", func(t *testing.T) {
		r := newRig(t)
		r.rules(t, "x/\n")
		r.once(t)
		write(t, filepath.Join(r.dir, "j.md"), "x")
		r.queued(t)
		p := filepath.Join(r.dir, rulesFile)
		os.Remove(p)
		os.Symlink("nowhere", p)
		w, s := r.open(t)
		if err := w.Start(context.Background()); err != nil {
			t.Fatal(err)
		}
		if err := s.Cycle(context.Background()); err == nil {
			t.Error("no error")
		}
		time.Sleep(500 * time.Millisecond)
		w.Close()
		r.gone(t, "/j.md")
		os.Remove(p)
		r.rules(t, "x/\n")
		r.held(t, "")
		r.there(t, "/j.md")
	})
}

func TestTwoFoldersWithOneName(t *testing.T) {
	r := newRig(t)
	r.putRemote(t, "/plan（1）/b.md", "b")
	r.once(t)
	write(t, filepath.Join(r.dir, "plan(1)", "a.md"), "a")
	for range 2 {
		res, _ := r.once(t)
		if len(res.Failed) > 0 || notSynced(res) != "" {
			t.Errorf("%+v", res)
		}
	}
	r.there(t, "/plan（1）/a.md")
}

func TestLinkOrFolderInTheSpace(t *testing.T) {
	for _, op := range []api.TreeOp{{Op: "symlink", Path: rulesFile, Target: "elsewhere"}, {Op: "mkdir", Path: rulesFile}} {
		t.Run(op.Op, func(t *testing.T) {
			r := newRig(t)
			if err := r.c.TreeOps(context.Background(), "s", r.branch, []api.TreeOp{op}, ""); err != nil {
				t.Fatal(err)
			}
			r.rules(t, "Journal/\n")
			write(t, filepath.Join(r.dir, "Journal", "j.md"), "x")
			write(t, filepath.Join(r.dir, "a.md"), "x")
			for range 2 {
				r.once(t)
			}
			r.gone(t, "/Journal/j.md")
			r.there(t, "/a.md")
			if op.Op == "symlink" {
				r.held(t, "")
				if got, _ := r.remote(t, rulesFile); got != "Journal/\n" {
					t.Errorf("space %q", got)
				}
			}
		})
	}
}

func TestRefusedRulesHold(t *testing.T) {
	r := newRig(t)
	r.rules(t, "x/\n")
	r.once(t)
	r.rules(t, "x/\nJournal/\n")
	r.putRemote(t, rulesFile, "x/\nPrivate/\n")
	write(t, filepath.Join(r.dir, "Private", "p.md"), "x")
	r.once(t)
	r.gone(t, "/Private/p.md")
	r.refuse(t, 403, "forbidden", "PUT /v2/spaces|POST /v2/spaces/s/files/batch", -1)
	r.rules(t, "x/\nJournal/\n# ok\n")
	r.once(t)
	r.gone(t, "/Private/p.md")
	r.refuse(t, 403, "forbidden", "x", 0)
	r.held(t, "")
	r.there(t, "/Private/p.md") // The edit has replaced the Space's text, as the message said.
}

func TestBothRulesInOneFileEndIt(t *testing.T) {
	r := newRig(t)
	b := *r
	b.dir, b.state = t.TempDir(), t.TempDir()
	r.rules(t, "work/\n")
	r.held(t, "")
	b.rules(t, "home/\n")
	res, _ := b.once(t)
	if notSynced(res) != rulesFile || !strings.Contains(res.NotSynced[0].Reason, "work/") {
		t.Fatalf("%+v", res)
	}
	b.rules(t, "home/\nwork/\n")
	for range 2 {
		b.held(t, "")
		r.held(t, "")
	}
	if got := read(t, filepath.Join(r.dir, rulesFile)); got != "home/\nwork/\n" {
		t.Errorf("%q", got)
	}
}

// A rule saved while a sync runs holds for what has not gone.
func TestRuleSavedWhileWritesWait(t *testing.T) {
	r := newRig(t)
	r.rules(t, "x/\n")
	r.once(t)
	write(t, filepath.Join(r.dir, "Journal", "j.md"), "x")
	write(t, filepath.Join(r.dir, "old.md"), "same")
	r.refuse(t, 503, "unavailable", writesMatch, -1)
	w, _ := r.start(t)
	defer w.Close()
	time.Sleep(300 * time.Millisecond)
	r.rules(t, "x/\nJournal/\n")
	os.Rename(filepath.Join(r.dir, "old.md"), filepath.Join(r.dir, "new.md"))
	r.refuse(t, 503, "unavailable", writesMatch, 0)
	res := r.drain(t, w)
	if len(res.NotSynced) > 0 {
		t.Errorf("%+v", res)
	}
	r.gone(t, "/Journal/j.md", "/old.md")
	r.there(t, "/new.md")
}

// A file that gives way to a link while its write waits is not sent: the rules may leave out the place it went to.
func TestLinkTakesThePlaceOfAWaitingFile(t *testing.T) {
	r := newRig(t)
	r.rules(t, "Private/\n")
	r.once(t)
	write(t, filepath.Join(r.dir, "d.md"), "x")
	write(t, filepath.Join(r.dir, "Private", "other.md"), "x")
	r.refuse(t, 503, "unavailable", writesMatch, -1)
	w, _ := r.start(t)
	defer w.Close()
	time.Sleep(300 * time.Millisecond)
	if err := os.Rename(filepath.Join(r.dir, "d.md"), filepath.Join(r.dir, "Private", "d.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("Private/d.md", filepath.Join(r.dir, "d.md")); err != nil {
		t.Fatal(err)
	}
	r.refuse(t, 503, "unavailable", "", 0)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if res := w.Drain(ctx, false); res.Pending > 0 {
		t.Errorf("%+v", res)
	}
	r.gone(t, "/Private/d.md")
	if n, err := r.c.StatTree(context.Background(), "s", r.branch, "/d.md"); err == nil && n.Kind == "file" {
		t.Error("the file was uploaded at its old place")
	}
}

func TestRuleSavedDuringALargeUpload(t *testing.T) {
	r := newRig(t)
	r.rules(t, "x/\n")
	r.once(t)
	os.WriteFile(filepath.Join(r.dir, "big.bin"), make([]byte, 70<<20), 0o644)
	r.refuse(t, 503, "unavailable", "complete", -1)
	w, _ := r.start(t)
	defer w.Close()
	eventually(t, "the last request of the upload", func() bool { return r.completes(t) })
	r.rules(t, "x/\nbig.bin\n")
	r.refuse(t, 503, "unavailable", "complete", 0)
	r.drain(t, w)
	r.gone(t, "/big.bin")
}

func (r *rig) completes(t *testing.T) bool {
	for k, n := range r.requests(t) {
		if strings.Contains(k, "complete") && n > 0 {
			return true
		}
	}
	return false
}

// cycleFails runs one sync that must stop, with a write waiting, and wants nothing sent.
func (r *rig) cycleFails(t *testing.T, want string) {
	t.Helper()
	w, s := r.open(t)
	defer w.Close()
	if err := w.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	err := s.Cycle(context.Background())
	if err == nil || !strings.Contains(err.Error(), want) {
		t.Errorf("err %v, want %q", err, want)
	}
	time.Sleep(300 * time.Millisecond)
}

func TestEditorEmptiesTheRulesFirst(t *testing.T) {
	r := newRig(t)
	r.rules(t, "Journal/\n")
	write(t, filepath.Join(r.dir, "Journal", "j.md"), "x")
	r.once(t)
	p := filepath.Join(r.dir, rulesFile)
	os.WriteFile(p, nil, 0o644)
	go func() { time.Sleep(700 * time.Millisecond); os.WriteFile(p, []byte("Journal/\nmore/\n"), 0o644) }()
	r.held(t, "", "/Journal/j.md")
}

func TestUnreadableRulesHoldWaitingWrites(t *testing.T) {
	for name, c := range map[string]struct {
		make func(t *testing.T, r *rig)
		want string
	}{
		"iCloud": {func(t *testing.T, r *rig) {
			os.Remove(filepath.Join(r.dir, rulesFile))
			write(t, filepath.Join(r.dir, "..mirabaseignore.icloud"), "bplist00")
		}, "iCloud"},
		"folder": {func(t *testing.T, r *rig) {
			os.Remove(filepath.Join(r.dir, rulesFile))
			os.Mkdir(filepath.Join(r.dir, rulesFile), 0o755)
		}, "not a file"},
		"utf16": {func(t *testing.T, r *rig) { r.rules(t, "\xff\xfeJ\x00") }, "UTF-8"},
		"space": {func(t *testing.T, r *rig) { r.putRemote(t, rulesFile, "\xff\xfeJ\x00") }, "in the Space"},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t)
			r.rules(t, "x/\n")
			r.once(t)
			write(t, filepath.Join(r.dir, "Journal", "j.md"), "x")
			r.queued(t)
			c.make(t, r)
			r.cycleFails(t, c.want)
			r.gone(t, "/Journal/j.md")
			os.RemoveAll(filepath.Join(r.dir, rulesFile))
			os.Remove(filepath.Join(r.dir, "..mirabaseignore.icloud"))
			r.rules(t, "x/\n# fixed\n")
			r.held(t, "")
			r.there(t, "/Journal/j.md")
		})
	}
}

func TestLinkOrFolderInTheSpaceAndNoneHere(t *testing.T) {
	for _, c := range []struct {
		op         api.TreeOp
		kind, left string
	}{
		{api.TreeOp{Op: "mkdir", Path: rulesFile}, "a folder named", rulesFile},
		{api.TreeOp{Op: "symlink", Path: rulesFile, Target: "elsewhere"}, "a link named", ""},
	} {
		t.Run(c.op.Op, func(t *testing.T) {
			r := newRig(t)
			if err := r.c.TreeOps(context.Background(), "s", r.branch, []api.TreeOp{c.op}, ""); err != nil {
				t.Fatal(err)
			}
			write(t, filepath.Join(r.dir, "a.md"), "x")
			r.cycleFails(t, c.kind)
			r.gone(t, "/a.md")
			r.rules(t, "")
			r.held(t, c.left)
			r.there(t, "/a.md")
		})
	}
}

// On a disk that tells upper from lower case two files can be the rules. Neither is taken for them.
func TestTwoRulesFiles(t *testing.T) {
	r := newRig(t)
	r.rules(t, "x/\n")
	r.once(t)
	write(t, filepath.Join(r.dir, "Journal", "j.md"), "x")
	r.queued(t)
	other := filepath.Join(r.dir, ".MirabaseIgnore")
	write(t, other, "Journal/\n")
	if read(t, filepath.Join(r.dir, rulesFile)) != "x/\n" {
		t.Skip("this disk does not tell upper from lower case")
	}
	r.cycleFails(t, "both here")
	r.gone(t, "/Journal/j.md")
	if err := os.Remove(filepath.Join(r.dir, rulesFile)); err != nil {
		t.Fatal(err)
	}
	r.held(t, "", "/Journal/j.md")
}

// Rules in the Space that a running sync cannot take hold up what already waits.
func TestRulesInTheSpaceTurnUnreadableWhileWritesWait(t *testing.T) {
	r := newRig(t)
	r.putRemote(t, "/next.txt", "\xff\xfeJ\x00")
	r.once(t)
	write(t, filepath.Join(r.dir, "Journal", "j.md"), "x")
	r.refuse(t, 503, "unavailable", "PUT /v2/spaces|POST /v2/spaces/s/files/batch", -1)
	w, s := r.start(t)
	defer w.Close()
	time.Sleep(300 * time.Millisecond)
	if err := r.c.TreeOps(context.Background(), "s", r.branch, []api.TreeOp{{Op: "move", From: "/next.txt", To: rulesFile}}, ""); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the run stops", func() bool { return s.Cycle(context.Background()) != nil })
	r.refuse(t, 503, "unavailable", "", 0)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if res := w.Drain(ctx, false); res.Pending == 0 || !strings.Contains(res.Blocked, "in the Space") {
		t.Errorf("%+v", res)
	}
	r.gone(t, "/Journal/j.md")
	r.putRemote(t, rulesFile, "Journal/\n")
	r.drain(t, w)
	r.gone(t, "/Journal/j.md")
}

// The state of an older version: no rules.json, only the hash in the manifest.
func TestRulesAfterAnUpgrade(t *testing.T) {
	for _, edit := range []bool{false, true} {
		r := newRig(t)
		r.rules(t, "Journal/\nx/\n")
		write(t, filepath.Join(r.dir, "Journal", "j.md"), "x")
		r.once(t)
		if err := os.Remove(filepath.Join(r.state, "rules.json")); err != nil {
			t.Fatal(err)
		}
		if edit {
			r.rules(t, "Journal/\n")
			r.held(t, "", "/Journal/j.md")
			if got, _ := r.remote(t, rulesFile); got != "Journal/\n" {
				t.Errorf("space %q", got)
			}
			continue
		}
		r.putRemote(t, rulesFile, "x/\n")
		r.held(t, rulesFile, "/Journal/j.md")
	}
}

func TestEmptyRulesDeleted(t *testing.T) {
	r := newRig(t)
	r.rules(t, "")
	r.held(t, "")
	os.Remove(filepath.Join(r.dir, rulesFile))
	r.held(t, "")
	r.held(t, "", rulesFile)
	if _, err := os.Stat(filepath.Join(r.dir, rulesFile)); err == nil {
		t.Error("back here")
	}
}

// Empty rules need no download, which the server can refuse: see TestRulesWhoseContentCannotBeRead.
func TestMountWithEmptyRules(t *testing.T) {
	r, b := newBetween(t)
	r.putRemote(t, rulesFile, "")
	b.run(func(w http.ResponseWriter, q *http.Request) bool {
		if isFile(q, "GET", rulesFile) {
			refused(w, 503, "original_unavailable")
			return true
		}
		return false
	})
	m := &workspace.Meta{ID: "id", Instance: "inst", Dir: r.dir, Space: "s", Branch: r.branch, APIURL: r.url, Mode: "mount"}
	w, err := workspace.Open(workspace.Config{API: r.c, Meta: m, StateDir: t.TempDir(), LocalIgnored: true})
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	if err := w.Start(context.Background()); err != nil {
		t.Error(err)
	}
}

// A mount that writes does not start without readable rules.
func TestMountNeedsRules(t *testing.T) {
	r := newRig(t)
	r.putRemote(t, rulesFile, "\xff\xfeJ\x00")
	for _, readOnly := range []bool{false, true} {
		m := &workspace.Meta{ID: "id", Instance: "inst", Dir: r.dir, Space: "s", Branch: r.branch, APIURL: r.url, Mode: "mount"}
		w, err := workspace.Open(workspace.Config{API: r.c, Meta: m, StateDir: t.TempDir(), LocalIgnored: true, ReadOnly: readOnly})
		if err != nil {
			t.Fatal(err)
		}
		if err := w.Start(context.Background()); (err == nil) != readOnly {
			t.Errorf("read-only %v: %v", readOnly, err)
		}
		w.Close()
	}
}
