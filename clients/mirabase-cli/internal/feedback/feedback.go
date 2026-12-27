// Package feedback prepares what a person may want to tell the project: a link to the public form with a few fixed
// facts filled in, and the problems of an engine log without anything of theirs. It sends nothing.
package feedback

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"regexp"
	"strings"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/logx"
)

// The form in .github/ISSUE_TEMPLATE. Released versions hold this address, so the file keeps its name and the id of the
// field that is filled in.
const (
	formURL   = "https://github.com/mirabase/mirabase/issues/new"
	formFile  = "01-tried.yml"
	formField = "setup"
)

var (
	versionShape = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$`)
	nameShape    = regexp.MustCompile(`^[A-Z][A-Za-z]{2,60}$`) // the class of an error, such as TypeError
	codeShape    = regexp.MustCompile(`^[a-z][a-z0-9]{0,19}(_[a-z0-9]{1,20}){0,7}$`)
)

// Version is v when it looks like a version, and "" otherwise: a server names its own.
func Version(v string) string {
	if versionShape.MatchString(v) {
		return v
	}
	return ""
}

// Code is c when it has the form of an error code, and "" otherwise: the code comes from the server.
func Code(c string) string {
	if codeShape.MatchString(c) && logx.Redact(c) == c {
		return c
	}
	return ""
}

// Link is the address of the form with the facts in its setup field. Callers pass fixed words, versions and codes only.
func Link(facts ...string) string {
	q := url.Values{"template": {formFile}}
	var known []string
	for _, f := range facts {
		if f != "" {
			known = append(known, f)
		}
	}
	if len(known) > 0 {
		q.Set(formField, strings.Join(known, ", "))
	}
	return formURL + "?" + q.Encode()
}

// maxProblems is how many problems of a log are kept, the latest ones: more would not be read before it is pasted.
const maxProblems = 30

// Log is what Problems found.
type Log struct {
	Lines []string // the latest problems, oldest first
	Found int      // all problems
	Read  int      // all lines read
	Other int      // lines that are not the engine's JSON, left out: a start that fails says why in one
}

// fields are the values taken from a line of the engine's log, with the only form each may have. Everything else in the
// line is left out, whatever it is called: a new field of a later engine is not shown until it is added here.
var fields = []struct {
	key, as string
	form    *regexp.Regexp
}{
	{"route", "", regexp.MustCompile(`^[A-Z]{3,7} (/(:[a-z_]+|\*|\.?[a-z0-9_-]{1,40}))+$`)},
	{"status", "status", regexp.MustCompile(`^[1-5][0-9]{2}$`)},
	{"stage", "stage", codeShape},
	{"code", "code", codeShape},
	{"error_code", "code", codeShape},
	{"error_kind", "kind", nameShape},
	{"reason_code", "reason", codeShape},
	{"err_name", "error", nameShape},
	{"attempts", "attempts", regexp.MustCompile(`^[0-9]{1,6}$`)},
	{"duration_ms", "ms", regexp.MustCompile(`^[0-9]{1,9}$`)},
	{"request_id", "request", regexp.MustCompile(`^req_[0-9a-f]{16}$`)},
}

var (
	timeShape  = regexp.MustCompile(`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$`)
	eventShape = regexp.MustCompile(`^[a-z][a-z0-9_]{0,40}(\.[a-z0-9_]{1,60}){1,3}$`)
	// A call frame in the engine's own code. The part before dist/ is where it is installed, and is not kept.
	frameShape = regexp.MustCompile(`(?m)^\s+at .*/(?:app|apps/mirabase-engine)/(dist/[a-z0-9/-]{1,120}\.js:\d{1,6}:\d{1,6})\)?$`)
)

// Problems reads a log of the engine and keeps its warnings, errors and failed requests (5xx), each as one line of
// known fields. A line that is not the engine's own JSON is counted and left out: nothing can tell what free text holds.
func Problems(r io.Reader) (Log, error) {
	var out Log
	in := bufio.NewReaderSize(r, 64<<10)
	for {
		line, err := readLine(in)
		if line != nil {
			out.Read++
			text, ours := problem(line)
			if !ours && len(bytes.TrimSpace(line)) > 0 {
				out.Other++
			}
			if text != "" {
				out.Found++
				if len(out.Lines) == maxProblems {
					out.Lines = out.Lines[1:]
				}
				out.Lines = append(out.Lines, text)
			}
		}
		if err == io.EOF {
			return out, nil
		}
		if err != nil {
			return out, err
		}
	}
}

// maxLine is the longest line looked at. The rest of a longer one is skipped, and the line no longer parses.
const maxLine = 1 << 20

func readLine(in *bufio.Reader) ([]byte, error) {
	var line []byte
	for {
		part, err := in.ReadSlice('\n')
		if room := maxLine - len(line); room > 0 {
			line = append(line, part[:min(len(part), room)]...)
		}
		if err == bufio.ErrBufferFull {
			continue
		}
		return line, err
	}
}

// problem is the line as it is shown, "" when it is no problem, and whether the engine's logger wrote it.
func problem(line []byte) (string, bool) {
	// Compose and kubectl write the name of the container before the line.
	start := strings.IndexByte(string(line), '{')
	if start < 0 {
		return "", false
	}
	var entry map[string]any
	dec := json.NewDecoder(strings.NewReader(string(line[start:])))
	dec.UseNumber()
	if dec.Decode(&entry) != nil || entry["service"] != "mirabase-engine" {
		return "", false
	}
	at, event, level := scalar(entry["time"]), scalar(entry["event"]), scalar(entry["level"])
	if !timeShape.MatchString(at) || !eventShape.MatchString(event) {
		return "", true
	}
	if level != "warn" && level != "error" && level != "fatal" {
		if level != "info" || !strings.HasPrefix(scalar(entry["status"]), "5") {
			return "", true
		}
	}
	parts := []string{at, level, event}
	for _, f := range fields {
		v := scalar(entry[f.key])
		switch {
		case !f.form.MatchString(v) || logx.Redact(v) != v:
		case f.as == "":
			parts = append(parts, v)
		default:
			parts = append(parts, f.as+"="+v)
		}
	}
	if frame := frameShape.FindStringSubmatch(scalar(entry["err_stack"])); frame != nil {
		parts = append(parts, "at "+frame[1])
	}
	return strings.Join(parts, " "), true
}

func scalar(v any) string {
	switch v := v.(type) {
	case string:
		return v
	case json.Number:
		return v.String()
	}
	return ""
}

// Summary says how much of the log is shown.
func (l Log) Summary() string {
	s := fmt.Sprintf("Log: %d %s in %d %s", l.Found, plural(l.Found, "problem"), l.Read, plural(l.Read, "line"))
	if l.Found > len(l.Lines) {
		s += fmt.Sprintf(", the latest %d shown", len(l.Lines))
	}
	if l.Other > 0 {
		s += fmt.Sprintf(", %d in another format left out", l.Other)
	}
	return s
}

func plural(n int, word string) string {
	if n == 1 {
		return word
	}
	return word + "s"
}
