// Package ignore implements the default ignore rules and .mirabaseignore, which uses gitignore syntax. Rules and paths are
// compared in one Unicode form: macOS can store the ü of a name as two characters.
//
// A rule is read as git reads it and as version 0.11.8 did, which differ for ** inside a name, a backslash and some
// brackets. What either reading leaves out is left out, in upper or lower case. A rule with ! brings back only what both
// readings name, in the case it is written in. So an upgrade uploads nothing that a rule in ASCII kept here, with one
// exception: [!x] no longer matches a slash.
package ignore

import (
	"errors"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
)

// Defaults are the paths ignored by default: version-control and dependency directories, the state that note-taking
// apps, editors and operating systems keep next to the files (an Obsidian vault's .obsidian/ and .trash/, swap, lock
// and backup files, Thumbs.db), and temporary files. None of it is content somebody wrote, and a synced vault would
// otherwise turn plugin settings and half-written temp files into search results and memories. A user rule such as
// !.obsidian/ in .mirabaseignore uploads one again, except .git (see Match). The last two are mirabase pull's record of
// what it downloaded (pull.ManifestName) and the temporary files it downloads into: local bookkeeping that sync and mount
// must not upload.
var Defaults = []string{
	".git/", "node_modules/", ".venv/", "__pycache__/", ".DS_Store",
	".obsidian/", ".trash/",
	"*.tmp", "*.temp", "*.swp", "*.swo", "*~", ".#*", "~$*", ".~lock.*#",
	"Thumbs.db", "desktop.ini",
	".mirabase-pull.json", ".mirabase-pull-*.tmp",
}

// DefaultsSummary names the default patterns briefly, for messages.
const DefaultsSummary = ".git/, node_modules/, .venv/, __pycache__/, app and OS state (.obsidian/, .trash/, .DS_Store, Thumbs.db), editor swap, lock and backup files, *.tmp"

// Secrets are files that usually hold credentials, ignored by default after Defaults. The patterns follow common
// .gitignore templates: environment files (but not their committed examples), private keys and certificates bundles,
// and credential files of common tools. A user rule such as !.env in .mirabaseignore uploads one again.
var Secrets = []string{
	".env", ".env.*", "!.env.example", "!.env.sample", "!.env.template", "!.env.dist",
	// Not *.key: Keynote documents use that extension. Add it to .mirabaseignore where it means a private key.
	"*.pem", "*.p12", "*.pfx", "*.jks", "*.keystore",
	"id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
	".netrc", ".npmrc", ".pypirc", ".git-credentials", ".htpasswd",
	".ssh/", ".aws/", ".gnupg/",
	"credentials.json", "service-account*.json", "*.tfvars", "terraform.tfstate*",
}

// SecretsSummary names the secret patterns briefly, for messages.
const SecretsSummary = ".env and .env.* (not .env.example), private keys (*.pem, *.p12, id_rsa...), credential files (.netrc, .npmrc, .aws/, credentials.json...)"

// FileName is the name of the user's rules file.
const FileName = ".mirabaseignore"

type rule struct {
	re *regexp.Regexp
	// also is a rule with ! as 0.11.8 read it. Both have to match.
	also    *regexp.Regexp
	negate  bool
	dirOnly bool
}

// Matcher decides whether a path stays local only.
type Matcher struct {
	rules []rule
	// kept leave out what they match whatever rules says.
	kept []*Matcher
}

// Check reports rules that cannot be read because the file is not UTF-8, such as the UTF-16 that some Windows programs
// write. Most of them would match nothing, and what they name would be uploaded.
func Check(userRules string) error {
	if !utf8.ValidString(userRules) || strings.Contains(userRules, "\x00") {
		return errors.New("it is not UTF-8 text, so its rules cannot be read; save it as UTF-8")
	}
	return nil
}

// lines returns the rules of a file without comments and empty lines.
func lines(userRules string) []string {
	var out []string
	// Some editors start a file with a byte order mark, which is not part of the first rule.
	for line := range strings.SplitSeq(strings.TrimPrefix(userRules, "\ufeff"), "\n") {
		if line = norm.NFC.String(trimEnd(line)); line != "" && !strings.HasPrefix(line, "#") {
			out = append(out, line)
		}
	}
	return out
}

func negates(line string) bool { return strings.HasPrefix(line, "!") }

// Covers reports whether next leaves out everything that old does. False can also mean that it does so in other words.
func Covers(next, old string) bool {
	have, want := lines(next), lines(old)
	if !slices.ContainsFunc(have, negates) {
		// Nothing is brought back, so the order does not count, and a rule of old that brings something back may go.
		missing, _ := Diff(next, old)
		return !slices.ContainsFunc(missing, func(line string) bool { return !negates(line) })
	}
	// It holds the rules of old in their order, and what it adds leaves out more.
	for _, line := range have {
		switch {
		case len(want) > 0 && line == want[0]:
			want = want[1:]
		case negates(line):
			return false
		}
	}
	return len(want) == 0
}

// Diff returns the rules of old that next does not have, and those that only next has.
func Diff(next, old string) (missing, added []string) {
	have, want := lines(next), lines(old)
	only := func(a, b []string) []string {
		return slices.DeleteFunc(slices.Clone(a), func(line string) bool { return slices.Contains(b, line) })
	}
	return only(want, have), only(have, want)
}

// New builds a Matcher from the default rules and Secrets, followed by the user's rules, which can negate a default
// with !. The Matcher also leaves out what a Matcher of one of kept does.
func New(userRules string, kept ...string) *Matcher {
	m := &Matcher{}
	for _, k := range kept {
		m.kept = append(m.kept, New(k))
	}
	for _, p := range Defaults {
		m.add(p)
	}
	for _, p := range Secrets {
		m.add(p)
	}
	for _, line := range lines(userRules) {
		m.add(line)
	}
	return m
}

func (m *Matcher) add(line string) {
	add := func(flags, expr string, dirOnly bool) {
		if re := compile(flags, expr); re != nil {
			m.rules = append(m.rules, rule{re: re, dirOnly: dirOnly})
		}
	}
	if negates(line) {
		now, dirOnly := pattern(line[1:], translate)
		before, _ := pattern(line[1:], translate0118)
		if also := compile("(?s)", before); also != nil {
			if re := compile("(?s)", now); re != nil {
				m.rules = append(m.rules, rule{re: re, also: also, negate: true, dirOnly: dirOnly})
			}
		}
		return
	}
	now, dirOnly := pattern(line, translate)
	add("(?is)", now, dirOnly)
	// 0.11.8 dropped a backslash at the start.
	if before, dirOnly := pattern(strings.TrimPrefix(line, `\`), translate0118); before != now {
		add("(?is)", before, dirOnly)
		add("(?s)", before, dirOnly) // Without regard to case, [!a] does not match A.
	}
}

// compile returns nil for an expression that matches nothing.
func compile(flags, expr string) *regexp.Regexp {
	re, err := regexp.Compile(flags + expr)
	if expr == "" || err != nil {
		return nil
	}
	return re
}

// pattern turns a rule without its ! into a regexp expression, "" when it matches nothing, and reports whether it names
// only folders.
func pattern(line string, translate func(string) (string, bool)) (expr string, dirOnly bool) {
	if dirOnly = strings.HasSuffix(line, "/"); dirOnly {
		line = strings.TrimRight(line, "/")
	}
	body, ok := translate(strings.TrimPrefix(line, "/"))
	if line == "" || !ok {
		return "", dirOnly
	}
	if !strings.Contains(line, "/") {
		body = "(?:.*/)?" + body
	}
	return "^" + body + "$", dirOnly
}

// trimEnd removes white space at the end of a line, except a space or tab after a backslash.
func trimEnd(line string) string {
	line = strings.TrimSuffix(line, "\r")
	s := strings.TrimRight(line, " \t\r")
	if escapes := len(s) - len(strings.TrimRight(s, `\`)); escapes%2 == 1 && len(s) < len(line) {
		return line[:len(s)+1]
	}
	return s
}

// translate turns a glob into a regexp expression. It returns ok=false for one that matches nothing in git.
func translate(p string) (string, bool) {
	var b strings.Builder
	for i := 0; i < len(p); i++ {
		switch p[i] {
		case '*':
			start := i
			for i+1 < len(p) && p[i+1] == '*' {
				i++
			}
			// Two stars cross folders only as a whole path segment.
			switch segment := i > start && (start == 0 || p[start-1] == '/'); {
			case segment && i+1 == len(p):
				b.WriteString(".*")
			case segment && p[i+1] == '/':
				b.WriteString("(?:.*/)?")
				i++
			default:
				b.WriteString("[^/]*")
			}
		case '?':
			b.WriteString("[^/]")
		case '[':
			expr, next, ok := translateCharClass(p, i)
			if !ok {
				return "", false
			}
			b.WriteString(expr)
			i = next
		case '\\':
			if i++; i == len(p) {
				return "", false
			}
			fallthrough
		default:
			_, size := utf8.DecodeRuneInString(p[i:])
			b.WriteString(regexp.QuoteMeta(p[i : i+size]))
			i += size - 1
		}
	}
	return b.String(), true
}

// translate0118 is the translate of version 0.11.8, except that [!x] does not match a slash.
func translate0118(p string) (string, bool) {
	var b strings.Builder
	for p != "" {
		_, size := utf8.DecodeRuneInString(p)
		switch p[0] {
		case '*':
			switch {
			case strings.HasPrefix(p, "**/"):
				b.WriteString("(?:.*/)?")
				size = 3
			case strings.HasPrefix(p, "**"):
				b.WriteString(".*")
				size = 2
			default:
				b.WriteString("[^/]*")
			}
		case '?':
			b.WriteString("[^/]")
		case '[':
			end := strings.IndexByte(p, ']')
			if end < 0 {
				b.WriteString(`\[`)
				break
			}
			set := p[1:end]
			size = end + 1
			if set != "" && (set[0] == '!' || set[0] == '^') {
				if set = set[1:]; set != "" {
					set = "/-/" + set // a range of its own, so that a - after it stays what it was
				}
				set = "^" + set
			}
			b.WriteString("[" + set + "]")
		default:
			b.WriteString(regexp.QuoteMeta(p[:size]))
		}
		p = p[size:]
	}
	return b.String(), true
}

func escapeClassRune(r rune) string {
	switch r {
	case '\\', ']', '-', '^', '[':
		return `\` + string(r)
	default:
		return string(r)
	}
}

type classAtom struct {
	r       rune
	escaped bool
	posix   string
}

var posixClasses = map[string]bool{
	"alnum": true, "alpha": true, "blank": true, "cntrl": true,
	"digit": true, "graph": true, "lower": true, "print": true,
	"punct": true, "space": true, "upper": true, "xdigit": true,
}

func posixClassPositive(name string) string {
	switch name {
	case "punct":
		// ASCII [:punct:] without '/' (0x2F).
		return `\x21-\x2e\x3a-\x40\x5b-\x60\x7b-\x7e`
	case "graph":
		// ASCII [:graph:] without '/' (0x2F).
		return `\x21-\x2e\x30-\x7e`
	case "print":
		// ASCII [:print:] without '/' (0x2F).
		return `\x20-\x2e\x30-\x7e`
	default:
		return "[:" + name + ":]"
	}
}

// translateCharClass turns a glob [...] class at p[start] into a regexp expression that never matches '/'.
// A leading ']' (immediately after '[' or '[!' / '[^') is treated as a literal member of the class, a backslash
// escapes the next character (including ']', '-', and '\') both when locating the closing ']' and when parsing ranges,
// and git's POSIX character classes ([:digit:], [:punct:], ...) are kept intact rather than split on their inner ']'.
// An unknown [:name:] class (including empty [::]) returns ok=false so the caller drops the rule, matching git.
func translateCharClass(p string, start int) (string, int, bool) {
	k := start + 1
	neg := false
	if k < len(p) && (p[k] == '!' || p[k] == '^') {
		neg = true
		k++
	}
	var atoms []classAtom
	closeIdx := -1
	for idx := k; idx < len(p); {
		if p[idx] == ']' && len(atoms) > 0 {
			closeIdx = idx
			break
		}
		if p[idx] == '[' && idx+1 < len(p) && p[idx+1] == ':' {
			if end := strings.IndexByte(p[idx+2:], ']'); end > 0 && p[idx+2+end-1] == ':' {
				name := p[idx+2 : idx+2+end-1]
				if !posixClasses[name] {
					return "", 0, false
				}
				atoms = append(atoms, classAtom{posix: name})
				idx += 2 + end + 1
				continue
			}
		}
		if p[idx] == '\\' {
			if idx+1 >= len(p) {
				break
			}
			r, size := utf8.DecodeRuneInString(p[idx+1:])
			atoms = append(atoms, classAtom{r: r, escaped: true})
			idx += 1 + size
			continue
		}
		r, size := utf8.DecodeRuneInString(p[idx:])
		atoms = append(atoms, classAtom{r: r, escaped: false})
		idx += size
	}
	if closeIdx < 0 {
		return `\[`, start, true
	}

	isRangeAt := func(idx int) bool {
		return idx+2 < len(atoms) &&
			atoms[idx].posix == "" &&
			atoms[idx+1].posix == "" && atoms[idx+1].r == '-' && !atoms[idx+1].escaped &&
			atoms[idx+2].posix == ""
	}

	var b strings.Builder
	if neg {
		b.WriteString("[^")
		for idx := 0; idx < len(atoms); idx++ {
			if isRangeAt(idx) {
				b.WriteString(escapeClassRune(atoms[idx].r))
				b.WriteByte('-')
				b.WriteString(escapeClassRune(atoms[idx+2].r))
				idx += 2
				continue
			}
			if atoms[idx].posix != "" {
				b.WriteString("[:")
				b.WriteString(atoms[idx].posix)
				b.WriteString(":]")
				continue
			}
			b.WriteString(escapeClassRune(atoms[idx].r))
		}
		b.WriteString("/]")
		return b.String(), closeIdx, true
	}

	wrote := false
	b.WriteByte('[')
	writeRange := func(lo, hi rune) {
		if lo > hi {
			b.WriteString(escapeClassRune(lo))
			b.WriteByte('-')
			b.WriteString(escapeClassRune(hi))
			wrote = true
			return
		}
		if lo == hi {
			if lo != '/' {
				b.WriteString(escapeClassRune(lo))
				wrote = true
			}
			return
		}
		if lo <= '/' && '/' <= hi {
			if lo < '/' {
				if lo == '/'-1 {
					b.WriteString(escapeClassRune(lo))
				} else {
					b.WriteString(escapeClassRune(lo))
					b.WriteByte('-')
					b.WriteString(escapeClassRune('/' - 1))
				}
				wrote = true
			}
			if hi > '/' {
				if hi == '/'+1 {
					b.WriteString(escapeClassRune(hi))
				} else {
					b.WriteString(escapeClassRune('/' + 1))
					b.WriteByte('-')
					b.WriteString(escapeClassRune(hi))
				}
				wrote = true
			}
			return
		}
		b.WriteString(escapeClassRune(lo))
		b.WriteByte('-')
		b.WriteString(escapeClassRune(hi))
		wrote = true
	}
	for idx := 0; idx < len(atoms); idx++ {
		if isRangeAt(idx) {
			writeRange(atoms[idx].r, atoms[idx+2].r)
			idx += 2
			continue
		}
		if atoms[idx].posix != "" {
			b.WriteString(posixClassPositive(atoms[idx].posix))
			wrote = true
			continue
		}
		if atoms[idx].r == '/' {
			continue
		}
		b.WriteString(escapeClassRune(atoms[idx].r))
		wrote = true
	}
	if !wrote {
		// Class matched only '/', which cannot match inside a path segment.
		return "[^\x00-\U0010ffff]", closeIdx, true
	}
	b.WriteByte(']')
	return b.String(), closeIdx, true
}

func (m *Matcher) one(rel string, isDir bool) (ignored, hit bool) {
	for _, r := range m.rules {
		if r.dirOnly && !isDir {
			continue
		}
		if r.re.MatchString(rel) && (r.also == nil || r.also.MatchString(rel)) {
			ignored, hit = !r.negate, true
		}
	}
	return ignored, hit
}

// copyLabel is what sync adds to the name of a file for its conflict copy.
var copyLabel = regexp.MustCompile(` \(conflict (?:[^/]* )?\d{4}-\d\d-\d\d \d{6}(?: \d+)?\)`)

// Match reports whether the absolute path p (starting with /) is ignored. As in git, everything under an ignored
// directory is ignored. Pass known=false when it is unknown whether the last element is a directory.
//
// .git is always ignored, a directory or the file of a worktree, and so is every name that a file system can take for it:
// the rules are synced, and git runs what .git holds. A conflict copy is ignored with the file that it was made from.
func (m *Matcher) Match(p string, isDir, known bool) bool {
	if slices.ContainsFunc(strings.Split(p, "/"), pathkey.IsDotGit) || m.match(p, isDir, known) {
		return true
	}
	of := p
	if strings.Contains(p, " (conflict ") {
		of = copyLabel.ReplaceAllString(p, "")
	}
	return of != p && m.match(of, isDir, known)
}

func (m *Matcher) match(p string, isDir, known bool) bool {
	for _, k := range m.kept {
		if k.match(p, isDir, known) {
			return true
		}
	}
	if len(p) > 1 && strings.HasSuffix(p, "/") {
		isDir = true
		known = true
	}
	rel := norm.NFC.String(strings.TrimRight(strings.TrimPrefix(p, "/"), "/"))
	if rel == "" {
		return false
	}
	parts := strings.Split(rel, "/")
	for i := 1; i < len(parts); i++ {
		if ig, _ := m.one(strings.Join(parts[:i], "/"), true); ig {
			return true
		}
	}
	if !known {
		if ig, hit := m.one(rel, true); hit {
			return ig
		}
		ig, _ := m.one(rel, false)
		return ig
	}
	ig, _ := m.one(rel, isDir)
	return ig
}
