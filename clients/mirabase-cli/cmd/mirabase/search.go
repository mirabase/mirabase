package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pull"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/termsafe"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
)

// search, ask and remember work on what is in effect in a Space. Everything they print was written by someone else, so
// it goes through termsafe, or through pathkey.Display for a path.

const spacesHelp = "Spaces to read, separated by commas: ids, ext:<id> or default (env MIRABASE_SPACE); without it, every Space the key can read"

const (
	excerptChars = 200 // the longest excerpt of a passage
	shortWidth   = 30  // a sentence narrower than this on the screen is shown with the one after it
)

type searchOpts struct {
	query, path        string
	spaces             []string
	limit              int
	memory, full, json bool
}

const searchUsage = "Usage: mirabase search <query> [--space s[,s2]] [--path /sub] [--limit N] [--memory] [--full] [--json]"

func parseSearch(args []string) (searchOpts, error) {
	fs := flag.NewFlagSet("search", flag.ExitOnError)
	o := searchOpts{}
	space := fs.String("space", envDefault("MIRABASE_SPACE"), spacesHelp)
	path := fs.String("path", "", "search only this directory or file")
	fs.IntVar(&o.limit, "limit", 10, fmt.Sprintf("results to show, 1 to %d", api.SearchMaxHits))
	fs.BoolVar(&o.memory, "memory", false, "search memories too, not only files, pages and conversations")
	fs.BoolVar(&o.full, "full", false, "print each passage in full instead of the sentence that matches best")
	fs.BoolVar(&o.json, "json", false, "print the server's response as one JSON object")
	setUsage(fs, searchUsage+`

Find passages in the current files of a Space. Each result shows the file, the version it was read from, the day that
version was written, and the sentence that matches best. Search needs no model and a read-only key is enough. Examples:
  mirabase search "launch date" --space default
  mirabase search "refund policy" --space ext:support --path /policies --json`)
	pos := parseFlags(fs, args)
	var err error
	if o.query, err = oneText(pos, "query", api.SearchQueryChars); err != nil {
		return o, usageError{fmt.Errorf("%s\n%w", searchUsage, err)}
	}
	if o.limit < 1 || o.limit > api.SearchMaxHits {
		return o, usageError{fmt.Errorf("--limit must be from 1 to %d", api.SearchMaxHits)}
	}
	if *path != "" {
		o.path = pull.CleanPath(*path)
	}
	if o.spaces, err = readSpaces(fs, *space); err != nil {
		return o, err
	}
	return o, nil
}

// readSpaces reads --space of search and ask. No --space means every Space; one without a name in it is a mistake, such
// as an unset variable in a script, and must not widen the search.
func readSpaces(fs *flag.FlagSet, value string) ([]string, error) {
	spaces := splitList(value)
	given := false
	fs.Visit(func(f *flag.Flag) { given = given || f.Name == "space" })
	if given && len(spaces) == 0 {
		return nil, usageError{errors.New("--space names no Space; leave it out to read every Space the key can read")}
	}
	return spaces, nil
}

// oneText takes the one text argument of search, ask and remember.
func oneText(pos []string, name string, limit int) (string, error) {
	if len(pos) > 1 {
		return "", fmt.Errorf("unexpected argument %q: put the %s in quotes", pos[1], name)
	}
	text := ""
	if len(pos) == 1 {
		text = strings.TrimSpace(pos[0])
	}
	switch {
	case text == "":
		return "", fmt.Errorf("<%s> is required", name)
	case !utf8.ValidString(text):
		return "", fmt.Errorf("the %s is not UTF-8 text", name)
	case utf8.RuneCountInString(text) > limit:
		return "", fmt.Errorf("the %s is longer than %d characters", name, limit)
	}
	return text, nil
}

func cmdSearch(ctx context.Context, args []string) error {
	o, err := parseSearch(args)
	if err != nil {
		return err
	}
	c, err := api.FromEnv()
	if err != nil {
		return err
	}
	_, err = withOutput(os.Stdout, func(w io.Writer) (int, error) { return 0, runSearch(ctx, c, w, os.Stderr, o) })
	return err
}

// checkedWriter keeps the first write error.
type checkedWriter struct {
	w   io.Writer
	err error
}

func (c *checkedWriter) Write(p []byte) (int, error) {
	if c.err != nil {
		return 0, c.err
	}
	n, err := c.w.Write(p)
	c.err = err
	return n, err
}

// withOutput runs a command that prints to w, and makes a write that failed, on a full disk for example, its error: half a
// result must not look like a success.
func withOutput(w io.Writer, run func(w io.Writer) (int, error)) (int, error) {
	out := &checkedWriter{w: w}
	code, err := run(out)
	if err == nil && out.err != nil {
		return 1, fmt.Errorf("the result could not be written: %w", out.err)
	}
	return code, err
}

func runSearch(ctx context.Context, c *api.Client, w, errw io.Writer, o searchOpts) error {
	in := api.SearchRequest{Query: o.query, SpaceIDs: o.spaces, Path: o.path, Limit: o.limit}
	if o.memory {
		in.Include = []string{"memory"}
	}
	res, err := c.Search(ctx, in, "mb-search-"+workspace.NewInstance())
	if err != nil {
		return requestError(err, o.spaces)
	}
	if o.json {
		return printDoc(w, res.Raw)
	}
	for i, hit := range res.Data {
		if i > 0 {
			fmt.Fprintln(w)
		}
		fmt.Fprintf(w, "%d. %s\n", i+1, sourceLine(source{hit.Path, hit.URL, hit.Title, hit.SourceType, hit.Text, hit.VersionID, hit.ModifiedAt, hit.SpaceName}))
		passage := excerpt(hit.Text, o.query)
		if o.full {
			passage = strings.TrimSpace(termsafe.Text(hit.Text))
		}
		fmt.Fprintln(w, indent(passage))
	}
	if len(res.Data) == 0 {
		if o.memory {
			fmt.Fprintln(errw, "no results")
		} else {
			fmt.Fprintln(errw, "no results; --memory searches memories too")
		}
	}
	printNotes(errw, res.Partial, res.PendingProcessing.Entries)
	return nil
}

// source is what identifies a passage: a file by its path, a web page by its address, anything else by its title.
type source struct {
	path, url, title, kind, text, version, modified, space string
}

func sourceLine(s source) string {
	name := ""
	switch {
	case s.path != "":
		name = pathkey.Display(s.path)
	case s.url != "":
		name = pathkey.Display(s.url)
	case s.title == "" || strings.HasPrefix(s.text, strings.TrimSuffix(s.title, "…")):
		// A memory or a short note has its own text as its title.
		name = cell(s.kind)
	default:
		name = fmt.Sprintf("%s (%s)", cell(s.title), cell(s.kind))
	}
	parts := []string{name, "version " + cell(s.version)}
	if t, err := time.Parse(time.RFC3339Nano, s.modified); err == nil {
		parts = append(parts, t.UTC().Format("2006-01-02"))
	}
	if s.space != "" {
		parts = append(parts, "Space "+cell(s.space))
	}
	return strings.Join(parts, "  ")
}

// printNotes says on standard error why a result may be weaker than usual.
func printNotes(errw io.Writer, partial bool, pending int64) {
	if partial {
		fmt.Fprintln(errw, "note: a part of the search was not available, so results may be missing or in a weaker order")
	}
	if pending > 0 {
		noun := "entries are"
		if pending == 1 {
			noun = "entry is"
		}
		fmt.Fprintf(errw, "note: %d %s still being processed and may be missing here\n", pending, noun)
	}
}

// printDoc writes a JSON document on one line.
func printDoc(w io.Writer, doc []byte) error {
	var line bytes.Buffer
	if err := json.Compact(&line, doc); err != nil {
		return err
	}
	_, err := fmt.Fprintf(w, "%s\n", termsafe.JSON(line.Bytes()))
	return err
}

func indent(s string) string { return "   " + strings.ReplaceAll(s, "\n", "\n   ") }

// requestError adds what to do next to the refusals of search, ask and remember.
func requestError(err error, spaces []string) error {
	var e *api.Error
	if !errors.As(err, &e) {
		return err
	}
	switch {
	case e.Status == 404 && len(spaces) > 0:
		return fmt.Errorf("Space %s was not found, or this key may not use it (%w)", strings.Join(spaces, ", "), err)
	case e.Status == 403 && e.RequiredCapability != "":
		return fmt.Errorf("this key may not do that: it lacks %s; use a key that has it (%w)", cell(e.RequiredCapability), err)
	case e.Status == 403:
		return fmt.Errorf("this key may not do that (%w)", err)
	case e.Status == 429 && e.Code != "quota_exceeded" && e.RetryAfter > 0:
		return fmt.Errorf("the server is busy: try again in %s (%w)", e.RetryAfter.Round(time.Second), err)
	}
	return err
}

// excerpt returns the sentence of a passage that has the most of the query in it, on one line, or the beginning of the
// passage when no word of the query occurs: a match by meaning. A heading or a very short sentence is shown with what
// follows it, and a long one is cut around the first match.
func excerpt(passage, query string) string {
	all := sentences(passage)
	if len(all) == 0 {
		return ""
	}
	terms := queryTerms(query)
	best, bestScore := 0, 0
	for i, s := range all {
		low, score := lower(s), 0
		for _, t := range terms {
			if strings.Contains(low, t) {
				score += 2 * utf8.RuneCountInString(t)
			}
		}
		// Between a heading and a sentence that match equally well, the sentence says more.
		if score > 0 && !strings.HasPrefix(s, "#") {
			score++
		}
		if score > bestScore {
			best, bestScore = i, score
		}
	}
	text := all[best]
	for i := best + 1; i < len(all) && (screenWidth(text) < shortWidth || strings.HasPrefix(text, "#") && i == best+1); i++ {
		if last, _ := utf8.DecodeLastRuneInString(text); !strings.ContainsRune("。！？", last) {
			text += " "
		}
		text += all[i]
	}
	return cut(text, terms)
}

// cut shortens text to excerptChars characters around the first of the terms.
func cut(text string, terms []string) string {
	runes := []rune(text)
	if len(runes) <= excerptChars {
		return text
	}
	first := len(runes)
	low := lower(text)
	for _, t := range terms {
		if at := strings.Index(low, t); at >= 0 {
			first = min(first, utf8.RuneCountInString(low[:at]))
		}
	}
	start := 0
	if first < len(runes) {
		start = min(max(0, first-excerptChars/4), len(runes)-excerptChars)
	}
	end := start + excerptChars
	// A mark or a joined character stays with the character before it.
	for start > 0 && joins(runes, start) {
		start--
	}
	for end < len(runes) && joins(runes, end) {
		end++
	}
	out := string(runes[start:end])
	if start > 0 {
		out = "…" + out
	}
	if end < len(runes) {
		out += "…"
	}
	return out
}

// screenWidth is about how many columns s takes: a Chinese, Japanese or Korean character takes two.
func screenWidth(s string) int {
	n := 0
	for _, r := range s {
		if n++; isWide(r) {
			n++
		}
	}
	return n
}

func isWide(r rune) bool {
	return unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul)
}

func joins(runes []rune, i int) bool {
	const zwj = '\u200d'
	return unicode.In(runes[i], unicode.M) || runes[i] == zwj || runes[i-1] == zwj
}

// lower keeps the number of characters, so that a position in the result is one in s.
func lower(s string) string { return strings.Map(unicode.ToLower, s) }

// sentences splits a passage at line breaks and at the end of sentences, Chinese and Japanese ones included. Each comes
// on one line, with single spaces.
func sentences(passage string) []string {
	var out []string
	runes := []rune(passage)
	from := 0
	add := func(to int) {
		if s := strings.Join(strings.Fields(termsafe.Line(string(runes[from:to]))), " "); s != "" {
			out = append(out, s)
		}
		from = to
	}
	for i, r := range runes {
		switch r {
		case '\n', '。', '！', '？':
			add(i + 1)
		case '.', '!', '?':
			if i+1 < len(runes) && unicode.IsSpace(runes[i+1]) {
				add(i + 1)
			}
		}
	}
	add(len(runes))
	return out
}

// queryTerms splits a query into lower-case words. Chinese, Japanese and Korean text has no spaces between words, so it
// is taken two characters at a time.
func queryTerms(query string) []string {
	var terms []string
	var word []rune
	seen := map[string]bool{}
	wide := false
	flush := func() {
		var found []string
		if !wide || len(word) < 3 {
			found = []string{string(word)}
		} else {
			for i := range len(word) - 1 {
				found = append(found, string(word[i:i+2]))
			}
		}
		for _, t := range found {
			if t != "" && !seen[t] {
				seen[t] = true
				terms = append(terms, t)
			}
		}
		word = nil
	}
	for _, r := range lower(query) {
		if len(word) > 0 && unicode.Is(unicode.M, r) {
			word = append(word, r)
			continue
		}
		nowWide, inWord := isWide(r), unicode.In(r, unicode.L, unicode.N)
		if !inWord || nowWide != wide {
			flush()
		}
		if wide = nowWide; inWord {
			word = append(word, r)
		}
	}
	flush()
	return terms
}
