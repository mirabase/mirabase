package ignore

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestDefaults(t *testing.T) {
	m := New("")
	for _, c := range []struct {
		p     string
		dir   bool
		known bool
		want  bool
	}{
		{"/.git", true, true, true},
		{"/.git", false, false, true}, // a worktree's .git is a pointer file; it matches when the type is unknown
		{"/a/.git/config", false, true, true},
		{"/node_modules/x/y.js", false, true, true},
		{"/pkg/node_modules", true, true, true},
		{"/.venv/bin/python", false, true, true},
		{"/src/__pycache__/m.pyc", false, true, true},
		{"/a/.DS_Store", false, true, true},
		{"/src/main.go", false, true, false},
		{"/node_modules.txt", false, true, false},
		{"/.gitignore", false, true, false},
		// pull's record of what it downloaded is local bookkeeping: sync and mount never upload it.
		{"/.mirabase-pull.json", false, true, true},
		{"/notes/.mirabase-pull.json", false, true, true},
		{"/.mirabase-pull.json.md", false, true, false},
		{"/notes/.mirabase-pull-0a1b2c3d4e5f.tmp", false, true, true},
		{"/.mirabase-pull-notes.md", false, true, false},
		// A notes vault: the app's own state and trash are not notes.
		{"/vault/.obsidian/workspace.json", false, true, true},
		{"/vault/.obsidian", true, true, true},
		{"/vault/.trash/old.md", false, true, true},
		{"/vault/obsidian-tips.md", false, true, false},
		// Temporary, swap, lock and backup files of editors and office programs.
		{"/notes/draft.md.tmp", false, true, true},
		{"/notes/export.temp", false, true, true},
		{"/notes/.plan.md.swp", false, true, true},
		{"/notes/plan.md~", false, true, true},
		{"/notes/.#plan.md", false, true, true},
		{"/reports/~$budget.xlsx", false, true, true},
		{"/reports/.~lock.budget.ods#", false, true, true},
		{"/photos/Thumbs.db", false, true, true},
		{"/photos/desktop.ini", false, true, true},
		{"/notes/template.md", false, true, false},
		{"/notes/tmp/plan.md", false, true, false},
		{"/reports/budget.xlsx", false, true, false},
	} {
		if got := m.Match(c.p, c.dir, c.known); got != c.want {
			t.Errorf("%s: got %v", c.p, got)
		}
	}
}

func TestUserRuleBringsADefaultBack(t *testing.T) {
	m := New("!.obsidian/\n!*.tmp\n")
	for p, want := range map[string]bool{
		"/vault/.obsidian/app.json": false,
		"/notes/draft.md.tmp":       false,
		"/vault/.trash/old.md":      true,
	} {
		if got := m.Match(p, false, true); got != want {
			t.Errorf("%s: got %v", p, got)
		}
	}
}

func TestUserRules(t *testing.T) {
	m := New("*.log\n/build/\n!keep.log\n!node_modules/\ndocs/**/draft.md\n")
	for p, want := range map[string]bool{
		"/a/b.log":             true,
		"/keep.log":            false,
		"/build/out":           true,
		"/src/build/out":       false,
		"/node_modules/a.js":   false,
		"/docs/x/y/draft.md":   true,
		"/docs/draft.md":       true,
		"/other/docs/draft.md": false,
	} {
		if got := m.Match(p, false, true); got != want {
			t.Errorf("%s: got %v", p, got)
		}
	}
}

func TestSecretsIgnoredByDefault(t *testing.T) {
	m := New("")
	for p, want := range map[string]bool{
		"/.env":                        true,
		"/app/.env.local":              true,
		"/.env.production":             true,
		"/.env.example":                false,
		"/app/.env.sample":             false,
		"/certs/server.pem":            true,
		"/talks/deck.key":              false, // Keynote
		"/home/id_ed25519":             true,
		"/home/id_ed25519.pub":         false,
		"/.npmrc":                      true,
		"/.aws/credentials":            true,
		"/gcp/service-account-ci.json": true,
		"/credentials.json":            true,
		"/infra/prod.tfvars":           true,
		"/notes/keys.md":               false,
		"/src/monkey.go":               false,
		"/environment.md":              false,
	} {
		if got := m.Match(p, false, true); got != want {
			t.Errorf("%s: got %v, want %v", p, got, want)
		}
	}
}

func TestSecretsOptIn(t *testing.T) {
	m := New("!.env\n!*.pem\n")
	for p, want := range map[string]bool{
		"/.env":            false,
		"/a/cert.pem":      false,
		"/.env.local":      true,
		"/.env.production": true,
	} {
		if got := m.Match(p, false, true); got != want {
			t.Errorf("%s: got %v, want %v", p, got, want)
		}
	}
}

func TestCharacterClassesAndTrailingSlash(t *testing.T) {
	m := New(strings.Join([]string{
		"foo[!0]bar",
		"bar[a/b]baz",
		"range[.-0]end",
		"[]a].txt",
		"x[!]a]y",
		"slash[/]only",
		"esc[a\\-z]",
		"[\\]]x",
		"star[\\*]",
		"q[\\!]r",
		"q[+-/]r",
		"span[/-/]only",
		"[![:digit:]]x",
		"neg[!a\\-z]x",
		"punct[[:punct:]]end",
		"graph[[:graph:]]end",
		"print[[:print:]]end",
		"mix[[:digit:]-z]end",
		"lead[]a[:digit:]]end",
		"hat[^0]bar",
		"negr[!a-c]x",
		"mid[a\\]b]x",
		"unclosed[ab",
	}, "\n") + "\n")
	for p, want := range map[string]bool{
		"/foo1bar":     true,
		"/foo0bar":     false,
		"/foo/bar":     false, // negated character class must not cross '/'
		"/barabaz":     true,
		"/bar/baz":     true, // as in 0.11.8, a class that names '/' matches it
		"/range.end":   true,
		"/range0end":   true,
		"/range/end":   true, // also by a range that spans '.'..'0'
		"/].txt":       true, // leading ']' in character class
		"/a.txt":       true,
		"/b.txt":       false,
		"/xby":         true, // leading ']' after '!' in negated class
		"/x]y":         false,
		"/xay":         false,
		"/x/y":         false,
		"/slash/only":  true,
		"/esca":        true, // [a\-z] is {a, -, z}, not range \..z
		"/esc-":        true,
		"/escz":        true,
		"/escb":        false,
		"/escm":        false,
		"/esc\\":       false,
		"/]x":          true, // [\]]x matches literal ]x
		"/\\]x":        false,
		"/star*":       true, // [\*] matches literal * only
		"/star\\":      false,
		"/q!r":         true, // [\!] is literal !, not negated
		"/q\\r":        false,
		"/qxr":         false,
		"/q+r":         true, // [+-/] spans +, ,, -, . and /
		"/q,r":         true,
		"/q-r":         true,
		"/q.r":         true,
		"/q/r":         true,
		"/span/only":   true,
		"/spanaonly":   false,
		"/ax":          true, // [![:digit:]]x matches non-digit + x, never a]x / ?]x / ]]x
		"/1x":          false,
		"/a]x":         false,
		"/?]x":         false,
		"/]]x":         false,
		"/negbx":       true, // [!a\-z]x excludes a, -, z (not range)
		"/neg-x":       false,
		"/negax":       false,
		"/negzx":       false,
		"/punct.end":   true, // [:punct:] matches '.' and '-' but never '/'
		"/punct-end":   true,
		"/punct/end":   false,
		"/graph.end":   true, // [:graph:] excludes '/' and space
		"/graph/end":   false,
		"/graph end":   false,
		"/print end":   true, // [:print:] includes space, excludes '/'
		"/print/end":   false,
		"/mix5end":     true, // [[:digit:]-z] treats '-' as literal, not range
		"/mix-end":     true,
		"/mixzend":     true,
		"/mixbend":     false,
		"/lead]end":    true, // leading ']' plus POSIX class
		"/leadaend":    true,
		"/lead7end":    true,
		"/leadbend":    false,
		"/hat1bar":     true, // '^' negates class and still excludes '/'
		"/hat0bar":     false,
		"/hat/bar":     false,
		"/negrdx":      true, // negated range [!a-c] excludes a..c and '/'
		"/negrax":      false,
		"/negrbx":      false,
		"/negrcx":      false,
		"/negr/x":      false,
		"/mid]x":       true, // escaped ']' in the middle of a class
		"/midax":       true,
		"/midbx":       true,
		"/mid\\x":      false,
		"/unclosed[ab": true, // unclosed '[' matches literally
		"/uncloseda":   false,
	} {
		if got := m.Match(p, false, true); got != want {
			t.Errorf("%s: got %v, want %v", p, got, want)
		}
	}

	// Trailing slashes on directory paths mark the path as a directory and honor both dir-only and negation rules.
	dirRule := New("foo/\n")
	if !dirRule.Match("/foo/", false, true) {
		t.Error("/foo/: expected trailing-slash path to match directory-only rule foo/")
	}
	negDir := New("*\n!foo/\n!foo/keep/\n")
	if negDir.Match("/foo/keep/", true, true) {
		t.Error("/foo/keep/: expected negated directory with trailing slash not to be ignored")
	}
	if !negDir.Match("/foo/drop/", true, true) {
		t.Error("/foo/drop/: expected non-negated directory with trailing slash to be ignored")
	}

	// Unknown POSIX class names (including empty [::]) drop the rule so it matches nothing, as git does.
	for _, tc := range []struct {
		rule  string
		paths []string
	}{
		{"[![:word:]]x", []string{"/a]x", "/ ]x", "/1]x", "/ax"}},
		{"[[:ascii:]]x", []string{"/ax", "/]x", "/a]x"}},
		{"[[:foo:]]x", []string{"/fx", "/ox", "/]x", "/f]x"}},
		{"[[::]]x", []string{"/:x", "/]x", "/:]x"}},
	} {
		um := New(tc.rule + "\n")
		for _, p := range tc.paths {
			if um.Match(p, false, true) {
				t.Errorf("rule %q unexpectedly matched %s", tc.rule, p)
			}
		}
	}

	// Escaped '[' or ':' inside a class must not turn into a POSIX class or fail to compile.
	for _, rule := range []string{`[\[:digit:]]x`, `[[\:digit:]]x`} {
		em := New(rule + "\n")
		for p, want := range map[string]bool{
			"/[]x": true,
			"/d]x": true,
			"/1x":  false,
			"/[x":  false,
		} {
			if got := em.Match(p, false, true); got != want {
				t.Errorf("rule %q on %s: got %v, want %v", rule, p, got, want)
			}
		}
	}
}

// Names outside ASCII, a byte order mark, upper and lower case, both Unicode forms of an accented letter, and
// backslashes. Each of these rules once matched nothing, so what it names was uploaded.
func TestRulesThatLookLikeTheNameMatchIt(t *testing.T) {
	nfd := "Tagebu\u0308cher"
	for _, c := range []struct {
		rule, path string
		want       bool
	}{
		{"日记/", "/日记/a.md", true},
		{"日记/", "/日己/a.md", false},
		{"/笔记/私人/", "/笔记/私人/a.md", true},
		{"私人*.md", "/x/私人 1.md", true},
		{"?记/", "/日记/a.md", true},
		{"[日月]记/", "/日记/a.md", true},
		{"[!日]记/", "/日记/a.md", false},
		{"[一-龥]记/", "/日记/a.md", true},
		{"**/日记/**", "/a/日记/b.md", true},
		{"Tagebücher/", "/Tagebücher/a.md", true},
		{"Tagebücher/", "/" + nfd + "/a.md", true},
		{nfd + "/", "/Tagebücher/a.md", true},
		{"Tageb[ü]cher/", "/" + nfd + "/a.md", true},
		{"été*.md", "/Été 2026.md", true},
		{"\ufeffJournal/", "/Journal/a.md", true},
		{"\ufeff# private\r\nJournal/\r\n", "/Journal/a.md", true},
		{"journal/", "/Journal/a.md", true},
		{"JOURNAL/", "/Journal/a.md", true},
		{"[a-k]ournal/", "/Journal/a.md", true},
		{"*.PSD", "/a.psd", true},
		{`\#plan.md`, "/#plan.md", true},
		{`\!plan.md`, "/!plan.md", true},
		{`plan \[a\].md`, "/plan [a].md", true},
		{`\*plan.md`, "/*plan.md", true},
		{`plan \*.md`, "/plan a.md", false},
		{`\*plan.md`, "/my plan.md", true}, // 0.11.8 dropped a backslash at the start
		{`plan\ `, "/plan ", true},
		{`plan\`, "/plan", false},
		{strings.Repeat("x", 70_000) + "\nJournal/", "/Journal/a.md", true},
	} {
		if got := New(c.rule).Match(c.path, false, true); got != c.want {
			t.Errorf("rule %.40q on %q: got %v, want %v", c.rule, c.path, got, c.want)
		}
	}
	if New("").Match("/日记/a.md", false, true) {
		t.Error("/日记/a.md is left out without a rule")
	}
	if !New("").Match("/Desktop.INI", false, true) {
		t.Error("/Desktop.INI: a default rule depends on case")
	}
}

func TestCheckRefusesOtherEncodings(t *testing.T) {
	for text, ok := range map[string]bool{
		"":                              true,
		"\ufeff日记/\n":                   true,
		"\xff\xfeJ\x00o\x00/\x00\n\x00": false, // UTF-16 with a byte order mark
		"J\x00o\x00/\x00\n\x00":         false, // UTF-16 without one
		"Tageb\xfccher/\n":              false, // Windows-1252
	} {
		if err := Check(text); (err == nil) != ok {
			t.Errorf("%q: %v", text, err)
		}
	}
}

// Whatever git leaves out is left out here. The second list has rules that leave out more, as they did in 0.11.8, or
// because a rule with ! goes by upper and lower case. Git compares bytes, so its ? and [...] never match a letter outside ASCII;
// here they do, and such rules are not in the list. A class that is not closed matches nothing in git either.
func TestAgreesWithGit(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is not installed")
	}
	dir := t.TempDir()
	git := func(stdin string, args ...string) string {
		cmd := exec.Command("git", append([]string{"-C", dir, "-c", "core.ignorecase=true", "-c", "core.precomposeunicode=true",
			"-c", "core.excludesFile=" + os.DevNull}, args...)...)
		cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL="+os.DevNull, "GIT_CONFIG_NOSYSTEM=1")
		cmd.Stdin = strings.NewReader(stdin)
		out, err := cmd.Output()
		var exit *exec.ExitError
		if err != nil && !(errors.As(err, &exit) && exit.ExitCode() == 1) { // check-ignore: nothing is ignored
			t.Fatalf("git %v: %v", args, err)
		}
		return string(out)
	}
	git("", "init", "-q")
	differs := map[string]bool{}
	paths := []string{
		"Journal/a.md", "journal/x/a.md", "日记/a.md", "x/日记/b.md", "日记.md", "私人 1.md", "Tagebücher/a.md",
		"foo", "foobar", "foo/x/bar", "fooxbar", "xfoo", "x/foo", "x/y/foo", "ab", "axxb", "a/b", "a/x/b", "a/x/y/b", "axx/b",
		"*foo", "a*b", "a?b", "#x", "!x", "[a]", "foo ", "a.md", "x/a.md", "x/keep.md",
	}
	same := []string{
		"Journal/", "journal/", "/journal/", "JOURNAL", "日记/", "/日记/", "日记", "日*/", "*记/", "x/日记/", "**/日记/", "日记.md", "私人*",
		"Tagebücher/", "\ufeffJournal/", "Journal/\r\n日记/\r", "foo", "/foo", "foo*", "*foo", "**foo", "foo**",
		"a/**/b", "a/**", "**/b", "/**/b", "**", "***", "a/***/b", "x/**/foo", "a?b", "a[x*]*b", "[a-f]oo", "[!a]foo", `a\*b`, `a\?b`, `\#x`,
		`\!x`, `\[a\]`, `fo\o`, `foo\`, `foo\ `, "foo ", `foo\\ `, "#x", "!x", "*.md\n!a.md", "x/*\n!x/keep.md", "x/\n!x/keep.md", "/*\n!/x/", "*\n!x/\n!f**o\n",
	}
	more := []string{"foo**bar", "a**b", `\*foo`, "*.MD\n!A.md", "a[/x]b", "*\n!\\#x"}
	for i, rules := range slices.Concat(same, more) {
		if err := os.WriteFile(filepath.Join(dir, ".gitignore"), []byte(rules), 0o600); err != nil {
			t.Fatal(err)
		}
		theirs := map[string]bool{}
		for _, p := range strings.Split(git(strings.Join(paths, "\x00")+"\x00", "check-ignore", "--no-index", "-z", "--stdin"), "\x00") {
			theirs[p] = true
		}
		m := New(rules)
		for _, p := range paths {
			got := m.Match("/"+p, false, true)
			if got && !theirs[p] && i >= len(same) {
				differs[rules] = true
				continue
			}
			if got != theirs[p] {
				t.Errorf("rules %q on %q: got %v, git says %v", rules, p, got, theirs[p])
			}
		}
	}
	for _, rules := range more {
		if !differs[rules] {
			t.Errorf("rules %q leave out the same as in git: they belong in the first list", rules)
		}
	}
}

func BenchmarkMatch(b *testing.B) {
	m := New("日记/\nJournal/\n*.psd\n")
	for b.Loop() {
		m.Match("/Projects/2026/Ferry kiosk/Meeting notes.md", false, true)
	}
}

func TestCovers(t *testing.T) {
	for _, c := range []struct {
		next, old string
		want      bool
	}{
		{"", "", true},
		{"a/\n", "", true},
		{"", "# only a comment\n", true},
		{"", "a/\n", false},
		{"!.obsidian/\n", "", false},
		{"# ours\r\nx/\r\na/\r\n!a/b\r\ny/\r\n", "a/\n!a/b\n", true},
		{"!a/b\na/\n", "a/\n!a/b\n", false},
		{"a/\n!a/b\n", "a/\n", false},
		{"b/\na/\n", "a/\nb/\n", true},
		{"a/\n", "a/\n!a/b\n", true},
		{"", "!.obsidian/\n", true},
		{"b/\n", "a/\n!a/b\n", false},
	} {
		if got := Covers(c.next, c.old); got != c.want {
			t.Errorf("Covers(%q, %q) = %v", c.next, c.old, got)
		}
	}
}

func TestDiff(t *testing.T) {
	missing, added := Diff("b/\n# x\n!.env\n", "a/\r\nb/\n")
	if !slices.Equal(missing, []string{"a/"}) || !slices.Equal(added, []string{"!.env"}) {
		t.Fatalf("missing %q, added %q", missing, added)
	}
}

func TestKeptRulesHoldBesideTheFile(t *testing.T) {
	m := New("!.obsidian/\nb/\n", "", "a/\n")
	for p, want := range map[string]bool{"/.obsidian/x": true, "/a/x": true, "/b/x": true, "/c/x": false} {
		if got := m.Match(p, false, true); got != want {
			t.Errorf("%s: %v", p, got)
		}
	}
}

// What leaves out is read widely, what brings back narrowly.
func TestWideAndNarrow(t *testing.T) {
	for _, c := range []struct {
		rules, path string
		want        bool
	}{
		{"priv**.md", "/Private/2026/a.md", true},
		{"[!a]bc", "/Abc", true},
		{"*.md\n!Plan.md", "/plan.md", true},
		{"*.md\n!Plan.md", "/Plan.md", false},
		{"*.md\n!日记.md", "/日记.md", false},
		{"*\n!a/\n!a**b", "/a/x/b", true},
		{`*.md` + "\n" + `!a\b.md`, "/ab.md", true}, // 0.11.8 did not read the backslash
	} {
		if got := New(c.rules).Match(c.path, false, true); got != c.want {
			t.Errorf("rules %q on %q: %v", c.rules, c.path, got)
		}
	}
}

// The rules are synced, so somebody else can write them, and git runs what .git holds.
func TestGitIsNeverSynced(t *testing.T) {
	m := New("!.git\n!.git/\n!.GIT\n!*\n")
	for p, want := range map[string]bool{
		"/.git": true, "/a/.git": true, "/.git/hooks/pre-commit": true, "/.Git/config": true, "/.g\u200bit/config": true,
		"/.git./config": true, "/a/.git ": true, "/GIT~1/config": true, "/.gitignore": false, "/git": false, "/.github/x": false,
	} {
		if got := m.Match(p, false, true); got != want {
			t.Errorf("%q: %v", p, got)
		}
	}
}

func TestConflictCopyGoesWithItsFile(t *testing.T) {
	const at = " (conflict my-mac (2) 2026-12-25 101112"
	for _, c := range []struct {
		rules, path string
		want        bool
	}{
		{"plan.md", "/a/plan" + at + ").md", true},
		{"/a/plan.md", "/a/plan" + at + " 3).md", true},
		{"plan.md", "/plan (conflict 2026-12-25 101112).md", true},
		{"plan.md", "/plan" + at + ")" + at + ").md", true},
		{"", "/.env" + at + ")", true},
		{"*conflict*", "/plan" + at + ").md", true},
		{"plan.md", "/plan (conflict of interest).md", false},
		{"plan.md", "/other" + at + ").md", false},
		{"*.md\n!plan.md", "/plan" + at + ").md", true},
	} {
		if got := New(c.rules).Match(c.path, false, true); got != c.want {
			t.Errorf("rules %q on %q: %v", c.rules, c.path, got)
		}
		if got := New("", c.rules).Match(c.path, false, true); got != c.want {
			t.Errorf("kept rules %q on %q: %v", c.rules, c.path, got)
		}
	}
}
