package syncer_test

import (
	"context"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
)

func (r *rig) rules(t *testing.T, text string) {
	t.Helper()
	write(t, filepath.Join(r.dir, ".mirabaseignore"), text)
}

// held runs sync and wants exactly the paths of want named as not synced, and none of them on the server.
func (r *rig) held(t *testing.T, want string, files ...string) {
	t.Helper()
	res, _ := r.once(t)
	if got := notSynced(res); got != want {
		t.Fatalf("not synced = %q, want %q", got, want)
	}
	for _, p := range files {
		if _, there := r.remote(t, p); there {
			t.Fatalf("%s was uploaded", p)
		}
	}
}

const rulesFile = "/.mirabaseignore"

// The server's version of .mirabaseignore does not take the place of the file here when it would leave out less. The run
// names it, and what the file here leaves out stays out, until somebody changes that file.
func TestWeakerRulesFromTheServerStayOut(t *testing.T) {
	const own = "Journal/\nPrivate/\n"
	for name, change := range map[string]func(t *testing.T, r *rig) string{
		"changed": func(t *testing.T, r *rig) string {
			r.putRemote(t, rulesFile, "Private/\n")
			return own
		},
		"changed twice": func(t *testing.T, r *rig) string {
			r.putRemote(t, rulesFile, "Private/\n")
			r.held(t, rulesFile, "/Journal/j.md")
			r.putRemote(t, rulesFile, "Private/\nother/\n")
			return own
		},
		"deleted, then another": func(t *testing.T, r *rig) string {
			r.deleteRemote(t, rulesFile)
			r.held(t, "", "/Journal/j.md")
			r.putRemote(t, rulesFile, "Private/\n")
			return own
		},
		"changed here too": func(t *testing.T, r *rig) string {
			r.rules(t, own+"more/\n")
			r.putRemote(t, rulesFile, "Private/\n")
			return own + "more/\n"
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t)
			write(t, filepath.Join(r.dir, "Journal", "j.md"), "mine\n")
			write(t, filepath.Join(r.dir, "Private", "p.md"), "mine\n")
			r.rules(t, own)
			r.held(t, "")
			want := change(t, r)
			write(t, filepath.Join(r.dir, "a.md"), "a\n")
			for range 2 {
				r.held(t, rulesFile, "/Journal/j.md", "/Private/p.md")
				if got := read(t, filepath.Join(r.dir, rulesFile)); got != want {
					t.Fatalf("the file here is %q", got)
				}
			}
			if _, there := r.remote(t, "/a.md"); !there {
				t.Fatal("the rest was not synced")
			}
			// A change here says what holds, on the server too.
			r.rules(t, "Private/\n# seen\n")
			r.held(t, "", "/Private/p.md")
			if _, there := r.remote(t, "/Journal/j.md"); !there {
				t.Fatal("/Journal/j.md was not uploaded")
			}
			if got, _ := r.remote(t, rulesFile); got != "Private/\n# seen\n" {
				t.Fatalf("the file on the server is %q", got)
			}
			r.held(t, "", "/Private/p.md")
			if c := conflictCopies(t, r.dir); c != nil {
				t.Fatalf("conflict copies: %q", c)
			}
		})
	}
}

// The rules here can also stay: with a comment more they replace the ones on the server, which can also be put right.
func TestOwnRulesWinOrArePutRight(t *testing.T) {
	r := newRig(t)
	write(t, filepath.Join(r.dir, "Journal", "j.md"), "mine\n")
	r.rules(t, "Journal/\n")
	r.held(t, "")
	for _, fix := range []func(){
		func() { r.rules(t, "Journal/\n# mine\n") },
		func() { r.putRemote(t, rulesFile, "Journal/\n# mine\n") },
	} {
		r.putRemote(t, rulesFile, "!.env\n")
		r.held(t, rulesFile, "/Journal/j.md")
		fix()
		for range 2 {
			r.held(t, "", "/Journal/j.md")
		}
		if got, _ := r.remote(t, rulesFile); got != "Journal/\n# mine\n" {
			t.Fatalf("the file on the server is %q", got)
		}
	}
}

// After a run has held weaker rules, the directory is synced from elsewhere: another computer, another spelling of the
// Space, or another Space. The file in it is still the one that leaves the notes out.
func TestRulesHoldForEverySyncOfTheDirectory(t *testing.T) {
	r := newRig(t)
	write(t, filepath.Join(r.dir, "Journal", "j.md"), "mine\n")
	r.rules(t, "Journal/\n")
	r.held(t, "")
	r.putRemote(t, rulesFile, "# none\n")
	r.held(t, rulesFile, "/Journal/j.md")

	other := *r
	other.state = newRig(t).state
	for range 2 {
		other.held(t, rulesFile, "/Journal/j.md")
	}
	space := newRig(t)
	space.dir = r.dir
	space.held(t, "", "/Journal/j.md")
}

// A second computer with rules of its own joins: they hold, and those of the server besides.
func TestOwnRulesOfASecondComputerHoldOn(t *testing.T) {
	r := newRig(t)
	r.putRemote(t, rulesFile, "drafts/\n")
	write(t, filepath.Join(r.dir, "Journal", "j.md"), "mine\n")
	write(t, filepath.Join(r.dir, "drafts", "d.md"), "mine\n")
	write(t, filepath.Join(r.dir, "a.md"), "a\n")
	r.rules(t, "Journal/\n")
	for range 2 {
		r.held(t, rulesFile, "/Journal/j.md", "/drafts/d.md")
	}
	if _, there := r.remote(t, "/a.md"); !there {
		t.Fatal("the rest was not synced")
	}
	r.rules(t, "drafts/\nJournal/\n")
	r.held(t, "", "/Journal/j.md", "/drafts/d.md")
}

// What is left out by default needs a file made here as well.
func TestDefaultRulesHoldOn(t *testing.T) {
	r := newRig(t)
	r.putRemote(t, rulesFile, "!.obsidian/\n")
	r.putRemote(t, "/.obsidian/theme.json", "{}\n")
	write(t, filepath.Join(r.dir, ".obsidian", "app.json"), "{}\n")
	for range 2 {
		r.held(t, rulesFile, "/.obsidian/app.json")
	}
	if _, err := os.Stat(filepath.Join(r.dir, rulesFile)); err == nil {
		t.Fatal("the rules were written")
	}
	r.rules(t, "!.obsidian/\n")
	r.held(t, "")
	if _, there := r.remote(t, "/.obsidian/app.json"); !there {
		t.Fatal("app.json was not uploaded")
	}
	if got := read(t, filepath.Join(r.dir, ".obsidian", "theme.json")); got != "{}\n" {
		t.Fatalf("theme.json = %q", got)
	}
}

// Without the server's rules nothing is synced: they may name what is here.
func TestRulesThatCannotBeTakenStop(t *testing.T) {
	stops := func(t *testing.T, r *rig, text string) {
		t.Helper()
		w, s := r.start(t)
		defer w.Close()
		r.putRemote(t, rulesFile, text)
		eventually(t, "the run stops", func() bool { return s.Cycle(context.Background()) != nil })
		if err := os.WriteFile(filepath.Join(r.dir, "Journal", "j.md"), []byte("mine\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := s.Cycle(context.Background()); err == nil || !strings.Contains(err.Error(), ".mirabaseignore") {
			t.Fatalf("cycle: %v", err)
		}
	}
	t.Run("not text", func(t *testing.T) {
		r := newRig(t)
		if err := os.Mkdir(filepath.Join(r.dir, "Journal"), 0o755); err != nil {
			t.Fatal(err)
		}
		stops(t, r, "J\x00o\x00")
		r.putRemote(t, rulesFile, "journal/\n")
		r.held(t, "", "/Journal/j.md")
	})
	t.Run("a file that cannot be replaced", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root writes everywhere")
		}
		r := newRig(t)
		if err := os.Mkdir(filepath.Join(r.dir, "Journal"), 0o755); err != nil {
			t.Fatal(err)
		}
		os.Chmod(r.dir, 0o555)
		defer os.Chmod(r.dir, 0o755)
		stops(t, r, "Journal/\n")
		os.Chmod(r.dir, 0o755)
		r.held(t, "", "/Journal/j.md")
	})
}

// Rules that only leave out more are taken over from the server without a word.
func TestMoreRulesFromTheServer(t *testing.T) {
	r := newRig(t)
	write(t, filepath.Join(r.dir, "Journal", "j.md"), "mine\n")
	write(t, filepath.Join(r.dir, "Work", "w.md"), "mine\n")
	r.rules(t, "Journal/\n!Journal/public/\n")
	r.once(t)
	r.putRemote(t, "/.mirabaseignore", "# ours\nWork/\nJournal/\n!Journal/public/\nlate/\n")
	r.held(t, "")
	if got := read(t, filepath.Join(r.dir, rulesFile)); !strings.Contains(got, "late/") {
		t.Fatalf("the file here is %q", got)
	}
}

// A folder or link in the place of .mirabaseignore on the server does not take the rules away.
func TestSomethingElseInPlaceOfTheRules(t *testing.T) {
	r := newRig(t)
	write(t, filepath.Join(r.dir, "Journal", "j.md"), "mine\n")
	r.rules(t, "Journal/\n")
	r.once(t)
	r.deleteRemote(t, "/.mirabaseignore")
	if err := r.c.TreeOps(context.Background(), "s", r.branch, []api.TreeOp{{Op: "symlink", Path: "/.mirabaseignore", Target: "a.md"}}, ""); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		r.held(t, "", "/Journal/j.md")
	}
	if got, _ := r.remote(t, rulesFile); got != "Journal/\n" {
		t.Fatalf("the Space has %q", got)
	}
}

// A rule added after an upload, the note deleted on the server, and the rule removed again, with and without a run in
// between: the note is still here.
func TestNoteStaysWhenItsRuleGoes(t *testing.T) {
	for _, between := range []bool{true, false} {
		r := newRig(t)
		note := filepath.Join(r.dir, "Journal", "j.md")
		write(t, note, "mine\n")
		r.once(t)
		r.rules(t, "Journal/\n")
		r.once(t)
		r.deleteRemote(t, "/Journal/j.md")
		if between {
			if _, st := r.once(t); !maps.Equal(st.LeftOut, map[string]bool{"/Journal/": false}) {
				t.Errorf("the empty folder counts: %v", st.LeftOut)
			}
		}
		r.rules(t, "# none\n")
		r.once(t)
		if got := read(t, note); got != "mine\n" {
			t.Fatalf("j.md = %q", got)
		}
		if _, there := r.remote(t, "/Journal/j.md"); !there {
			t.Fatal("j.md was not uploaded")
		}
	}
}

// A note that was moved out of the directory while a rule named it is not deleted on the server when the rule goes.
func TestNoteMovedOutUnderARuleComesBack(t *testing.T) {
	r := newRig(t)
	note := filepath.Join(r.dir, "Journal", "j.md")
	write(t, note, "mine\n")
	r.once(t)
	r.rules(t, "Journal/\n")
	r.once(t)
	os.RemoveAll(filepath.Dir(note))
	r.once(t)
	r.rules(t, "# none\n")
	r.once(t)
	if got := read(t, note); got != "mine\n" {
		t.Fatalf("j.md = %q", got)
	}
}

// A rule and the deletion of what it names arrive in one run, as on a second computer: the note stays here.
func TestRuleArrivesWithTheDeletion(t *testing.T) {
	r := newRig(t)
	note := filepath.Join(r.dir, "Journal", "j.md")
	write(t, note, "mine\n")
	r.once(t)
	r.putRemote(t, rulesFile, "Journal/\n")
	r.deleteRemote(t, "/Journal/j.md")
	for range 2 {
		r.held(t, "", "/Journal/j.md")
	}
	if got := read(t, note); got != "mine\n" {
		t.Fatalf("j.md = %q", got)
	}
}

// What the rules name and the server has is named although it is no longer here.
func TestLeftOutNamesWhatOnlyTheServerHas(t *testing.T) {
	r := newRig(t)
	write(t, filepath.Join(r.dir, "Journal", "2024", "j.md"), "mine\n")
	write(t, filepath.Join(r.dir, "Tagebu\u0308cher", "a.md"), "mine\n")
	write(t, filepath.Join(r.dir, "x.log"), "log\n")
	r.once(t)
	r.rules(t, "Journal/\n*.log\nTagebücher/\n")
	for _, p := range []string{"Journal", "x.log"} {
		if err := os.RemoveAll(filepath.Join(r.dir, p)); err != nil {
			t.Fatal(err)
		}
	}
	_, st := r.once(t)
	if want := map[string]bool{"/Journal/": true, "/x.log": true, "/Tagebu\u0308cher/": true}; !maps.Equal(st.LeftOut, want) {
		t.Fatalf("left out: %+v", st.LeftOut)
	}
}

// The placeholder of a file can spell its name in another Unicode form than the server. It is one file.
func TestDecomposedNameInICloudIsNamedOnce(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("iCloud Drive and disks that take both forms for one name are on macOS")
	}
	r := newRig(t)
	r.putRemote(t, "/Café.md", "text\n")
	write(t, filepath.Join(r.dir, ".Cafe\u0301.md.icloud"), "bplist")
	r.held(t, "/Café.md")
}

// The placeholder of .mirabaseignore means that the rules cannot be read, not that there are none.
func TestRulesOnlyInICloudStop(t *testing.T) {
	r := newRig(t)
	w, s := r.start(t)
	defer w.Close()
	write(t, filepath.Join(r.dir, "Journal", "j.md"), "mine\n")
	write(t, filepath.Join(r.dir, "..mirabaseignore.icloud"), "bplist")
	if err := s.Cycle(context.Background()); err == nil || !strings.Contains(err.Error(), "iCloud") {
		t.Fatalf("cycle: %v", err)
	}
	if _, there := r.remote(t, "/Journal/j.md"); there {
		t.Fatal("j.md was uploaded")
	}
}
