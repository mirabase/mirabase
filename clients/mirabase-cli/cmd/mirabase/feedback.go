package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"runtime/debug"
	"strings"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/feedback"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/logx"
)

func cliFact() string { return "CLI " + feedback.Version(version) }

// tellUs is the line that names the form, with the version, the system and facts filled in.
func tellUs(facts ...string) string {
	return "Tell us what happened: " + feedback.Link(append([]string{cliFact(), runtime.GOOS + "/" + runtime.GOARCH}, facts...)...)
}

// unexpected returns the code of an error that is a fault of Mirabase. The message of any other error says what to do,
// and a link to a form after it would only be in the way.
func unexpected(err error) (string, bool) {
	if api.StatusOf(err) != http.StatusInternalServerError {
		return "", false
	}
	return strings.TrimSpace("500 " + feedback.Code(api.CodeOf(err))), true
}

// reportPanic prints what Go would print for a panic, without credentials, and where to report it.
func reportPanic() {
	if r := recover(); r != nil {
		logx.Printf("mirabase: panic: %v\n\n%s", r, debug.Stack())
		logx.Printf("%s", tellUs("error panic"))
		os.Exit(2)
	}
}

const feedbackUsage = `Usage: mirabase feedback [--log <file>|-]

Print your version and system, and the warnings and errors of an engine log, as text to paste into the form it names.
Nothing is sent. A self-hosted server is asked for its version. From the log it keeps times, event names, codes and
request ids; keys, addresses, file names and the text of files and memories are left out. Example:
  docker compose -f compose.quickstart.yml logs --no-color engine | mirabase feedback --log -`

func cmdFeedback(ctx context.Context, args []string, in io.Reader, out, notes io.Writer) error {
	fs := flag.NewFlagSet("feedback", flag.ExitOnError)
	log := fs.String("log", "", "an engine log to take the problems from; - reads standard input")
	setUsage(fs, feedbackUsage)
	if pos := parseFlags(fs, args); len(pos) > 0 {
		return usageError{fmt.Errorf("unexpected argument %q\n\n%s", pos[0], feedbackUsage)}
	}
	var problems *feedback.Log
	if *log != "" {
		if *log != "-" {
			f, err := os.Open(*log)
			if err != nil {
				return err
			}
			defer f.Close()
			in = f
		}
		found, err := feedback.Problems(in)
		if err != nil {
			return fmt.Errorf("read the log: %w", err)
		}
		problems = &found
	}
	system := runtime.GOOS + "/" + runtime.GOARCH
	server := serverFact(ctx)
	fmt.Fprintf(out, "%s\nSystem %s\nServer: %s\n", cliFact(), system, server)
	if problems != nil {
		fmt.Fprintln(out, problems.Summary())
		for _, line := range problems.Lines {
			fmt.Fprintln(out, "  "+line)
		}
	}
	if problems != nil && problems.Found == 0 && problems.Other > 0 {
		fmt.Fprint(notes, "\nLines in another format can hold private data. If the engine did not start, one of them says why: add that line yourself, without private data.\n")
	}
	fmt.Fprintf(notes, "\nNothing was sent. Read the text above and paste what you want to share here:\n%s\n", feedback.Link(cliFact(), system, server))
	return nil
}

// serverFact says which kind of server the environment names, and the version of a self-hosted one. The address is not
// part of it. Mirabase Cloud is not asked: nothing goes to Mirabase from here.
func serverFact(ctx context.Context) string {
	base := api.EnvBaseURL()
	if base == "" {
		return "Mirabase Cloud (MIRABASE_API_URL is not set)"
	}
	u, err := url.Parse(base)
	if err != nil || api.CheckBaseURL(base) != nil {
		return "MIRABASE_API_URL is not valid"
	}
	if host := strings.ToLower(strings.TrimSuffix(u.Hostname(), ".")); host == "mirabase.io" || strings.HasSuffix(host, ".mirabase.io") {
		return "Mirabase Cloud"
	}
	v, err := engineVersion(ctx, strings.TrimRight(base, "/"))
	if err != nil {
		return "self-hosted, engine did not answer"
	}
	return "self-hosted, engine " + v
}

func engineVersion(ctx context.Context, base string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/health", nil)
	if err != nil {
		return "", err
	}
	// No key is sent, and a redirect is not followed: only the server that was named is asked.
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	var health struct {
		Service struct {
			Version string `json:"version"`
		} `json:"service"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&health); err != nil {
		return "", err
	}
	if v := feedback.Version(health.Service.Version); v != "" {
		return v, nil
	}
	return "", errors.New("no version")
}
