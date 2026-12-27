package ignore

import (
	"bufio"
	"math/rand/v2"
	"regexp"
	"strings"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
)

// before is the matcher of version 0.11.8, copied. With slash, [!x] also matches a slash, as it did there.
type before struct {
	rules []rule
	slash bool
}

func newBefore(userRules string, slash bool) *before {
	m := &before{slash: slash}
	for _, p := range Defaults {
		m.add(p)
	}
	for _, p := range Secrets {
		m.add(p)
	}
	sc := bufio.NewScanner(strings.NewReader(userRules))
	for sc.Scan() {
		m.add(sc.Text())
	}
	return m
}

func (m *before) add(line string) {
	line = strings.TrimRight(line, " \t\r")
	if line == "" || strings.HasPrefix(line, "#") {
		return
	}
	r := rule{}
	if strings.HasPrefix(line, "!") {
		r.negate = true
		line = line[1:]
	} else if strings.HasPrefix(line, `\`) {
		line = line[1:]
	}
	if strings.HasSuffix(line, "/") {
		r.dirOnly = true
		line = strings.TrimRight(line, "/")
	}
	if line == "" {
		return
	}
	anchored := strings.Contains(line, "/")
	line = strings.TrimPrefix(line, "/")
	expr := "^"
	if !anchored {
		expr += "(?:.*/)?"
	}
	expr += m.translate(line) + "$"
	re, err := regexp.Compile(expr)
	if err != nil {
		return
	}
	r.re = re
	m.rules = append(m.rules, r)
}

func (m *before) translate(p string) string {
	var b strings.Builder
	for i := 0; i < len(p); i++ {
		c := p[i]
		switch c {
		case '*':
			if i+1 < len(p) && p[i+1] == '*' {
				if i+2 < len(p) && p[i+2] == '/' {
					b.WriteString("(?:.*/)?")
					i += 2
				} else {
					b.WriteString(".*")
					i++
				}
			} else {
				b.WriteString("[^/]*")
			}
		case '?':
			b.WriteString("[^/]")
		case '[':
			j := strings.IndexByte(p[i:], ']')
			if j < 0 {
				b.WriteString(`\[`)
				continue
			}
			set := p[i+1 : i+j]
			if strings.HasPrefix(set, "!") {
				set = "^" + set[1:]
			}
			if !m.slash && len(set) > 1 && set[0] == '^' {
				set = "^/-/" + set[1:]
			}
			b.WriteString("[" + set + "]")
			i += j
		default:
			b.WriteString(regexp.QuoteMeta(string(c)))
		}
	}
	return b.String()
}

func (m *before) one(rel string, isDir bool) (ignored bool) {
	for _, r := range m.rules {
		if (!r.dirOnly || isDir) && r.re.MatchString(rel) {
			ignored = !r.negate
		}
	}
	return ignored
}

func (m *before) match(p string, isDir bool) bool {
	parts := strings.Split(strings.TrimPrefix(p, "/"), "/")
	for i := 1; i < len(parts); i++ {
		if m.one(strings.Join(parts[:i], "/"), true) {
			return true
		}
	}
	return m.one(strings.Join(parts, "/"), isDir)
}

var globParts = []string{"a", "b", "A", "foo", "Foo", "1", "-", ".", " ", "#", "!", "]", "[", `\`, "*", "*", "**", "**", "***", "?", "/", "/", "/**/",
	"[ab]", "[a-c]", "[!a]", "[^A]", "[!a-c]", "[a/b]", "[+-9]", "[/]", "[]a]", "[!]a]", "[!]", "[-a]", "[!-a]", "[a-]", `[\d]`, `[!\w]`, `[a\]b]`,
	`[\a]`, "[[:digit:]]", "[![:digit:]]", ".md", ".env", ".git"}

func randomRules(r *rand.Rand) string {
	var b strings.Builder
	for range 1 + r.IntN(3) {
		if r.IntN(3) == 0 && b.Len() > 0 {
			b.WriteString("!")
		}
		for range 1 + r.IntN(5) {
			b.WriteString(globParts[r.IntN(len(globParts))])
		}
		b.WriteString([]string{"\n", "\n", "/\n", " \r\n"}[r.IntN(4)])
	}
	return b.String()
}

// randomPath returns a path that a rule of rules may name, or "" for one that is never uploaded.
func randomPath(r *rand.Rand, rules string) string {
	fill := []string{"a", "b", "A", "B", "c", "foo", "Foo", "1", "-", ".", "x", "é", "日", "]", "[", "/", "a/b", ""}
	any := func() string { return fill[r.IntN(len(fill))] }
	lines := strings.Split(strings.TrimSpace(rules), "\n")
	line := strings.TrimRight(strings.TrimLeft(lines[r.IntN(len(lines))], `!\`), " \r")
	var b strings.Builder
	if r.IntN(3) == 0 {
		b.WriteString(any() + "/")
	}
	for i := 0; i < len(line); i++ {
		switch c := line[i]; {
		case c == '*' || c == '?':
			b.WriteString(any())
		case c == '[' && strings.Contains(line[i:], "]"):
			b.WriteString(any())
			i += strings.IndexByte(line[i:], ']')
		case c == '\\':
		case r.IntN(12) == 0:
			b.WriteString(any())
		case r.IntN(12) == 0:
			b.WriteString(strings.ToUpper(string(c)))
		default:
			b.WriteByte(c)
		}
	}
	if r.IntN(4) == 0 {
		b.WriteString("/" + any())
	}
	p := "/" + strings.Trim(b.String(), "/")
	if p == "/" || pathkey.Validate(p) != nil {
		return ""
	}
	return p
}

// An upgrade from 0.11.8 uploads nothing that the same rules kept here, except what [!x] kept by matching a slash.
func TestLeavesOutWhat0118LeftOut(t *testing.T) {
	r := rand.New(rand.NewPCG(1, 2))
	pairs, left, slash := 0, 0, 0
	for range 2_000 {
		rules := randomRules(r)
		now, then, exact := New(rules), newBefore(rules, false), newBefore(rules, true)
		for range 10 {
			p := randomPath(r, rules)
			if p == "" {
				continue
			}
			pairs++
			isDir := r.IntN(3) == 0
			if exact.match(p, isDir) {
				left++
			}
			if now.Match(p, isDir, true) {
				continue
			}
			if then.match(p, isDir) {
				t.Fatalf("rules %q on %q (folder: %v): 0.11.8 leaves it out", rules, p, isDir)
			}
			if exact.match(p, isDir) {
				slash++
			}
		}
	}
	if left < pairs/10 {
		t.Errorf("only %d of %d paths were left out by 0.11.8, which says little", left, pairs)
	}
	t.Logf("%d paths, %d left out by 0.11.8; %d of them are not now, because [!x] matched a slash", pairs, left, slash)
}
