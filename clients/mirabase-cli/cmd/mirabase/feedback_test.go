package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
)

// A fault of the server gets the link; an error whose message says what to do does not.
func TestOnlyAFaultOfMirabaseNamesTheForm(t *testing.T) {
	wrapped := fmt.Errorf("read /salary.xlsx: %w", &api.Error{Status: 500, Code: "internal", Message: "salary.xlsx"})
	code, ok := unexpected(wrapped)
	if !ok || code != "500 internal" {
		t.Fatalf("a 500 gives %q, %v", code, ok)
	}
	line := tellUs("error " + code)
	if strings.Contains(line, "salary") || !strings.Contains(line, "error+500+internal") || !strings.Contains(line, runtime.GOOS) {
		t.Fatalf("line %q", line)
	}
	if code, ok := unexpected(&api.Error{Status: 500, Code: "salary.xlsx"}); !ok || code != "500" {
		t.Fatalf("a code that is not one gives %q, %v", code, ok)
	}
	for _, err := range []error{
		errors.New("MIRABASE_API_KEY is not set"), usageError{errors.New("usage")}, context.Canceled,
		&api.Error{Status: 401, Code: "unauthorized"}, &api.Error{Status: 404, Code: "not_found"},
		&api.Error{Status: 429, Code: "rate_limited"}, &api.Error{Status: 503, Code: "answer_not_configured"},
	} {
		if _, ok := unexpected(err); ok {
			t.Errorf("%v names the form", err)
		}
	}
}

// The self-hosted server is asked for its version without the key, and its address is in none of the output.
func TestFeedbackShowsTheVersionAndNotTheAddress(t *testing.T) {
	var asked []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = append(asked, r.Method+" "+r.URL.String()+" "+r.Header.Get("Authorization"))
		fmt.Fprint(w, `{"ok":true,"service":{"version":"0.12.1"}}`)
	}))
	defer srv.Close()
	t.Setenv("MIRABASE_API_URL", srv.URL)
	t.Setenv("MIRABASE_API_KEY", "mb_live_abcdef123456")
	var out, notes bytes.Buffer
	log := `{"level":"error","time":"2026-12-27T08:00:00.000Z","service":"mirabase-engine","event":"job.failed"}`
	if err := cmdFeedback(context.Background(), []string{"--log", "-"}, strings.NewReader(log), &out, &notes); err != nil {
		t.Fatal(err)
	}
	want := "CLI dev\nSystem " + runtime.GOOS + "/" + runtime.GOARCH + "\nServer: self-hosted, engine 0.12.1\n" +
		"Log: 1 problem in 1 line\n  2026-12-27T08:00:00.000Z error job.failed\n"
	if out.String() != want {
		t.Fatalf("printed\n%s\nwant\n%s", out.String(), want)
	}
	if len(asked) != 1 || asked[0] != "GET /health " {
		t.Fatalf("the server was asked %q", asked)
	}
	if !strings.Contains(notes.String(), "Nothing was sent.") || !strings.Contains(notes.String(), "engine+0.12.1") {
		t.Fatalf("notes %q", notes.String())
	}
	for _, private := range []string{"127.0.0.1", "mb_live"} {
		if strings.Contains(out.String()+notes.String(), private) {
			t.Errorf("%s is in the output", private)
		}
	}
}

// A start that fails is written as plain text: the output must not read as if the log were fine.
func TestFeedbackSaysThatALogOfPlainTextWasLeftOut(t *testing.T) {
	t.Setenv("MIRABASE_API_URL", "")
	var out, notes bytes.Buffer
	log := "engine-1  | [2026-12-27 08:00:05.000] mirabase starter serve failed: cannot reach lin.example.com\n"
	if err := cmdFeedback(context.Background(), []string{"--log", "-"}, strings.NewReader(log), &out, &notes); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "Log: 0 problems in 1 line, 1 in another format left out\n") || !strings.Contains(notes.String(), "If the engine did not start") {
		t.Fatalf("printed\n%s%s", out.String(), notes.String())
	}
	if strings.Contains(out.String()+notes.String(), "lin.example.com") {
		t.Fatal("the line itself is in the output")
	}
}

func TestServerFact(t *testing.T) {
	// A redirect is not followed, so no other server learns of the request.
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("the redirect was followed") }))
	defer other.Close()
	moved := httptest.NewServer(http.RedirectHandler(other.URL, http.StatusFound))
	defer moved.Close()
	for base, want := range map[string]string{
		"":                               "Mirabase Cloud (MIRABASE_API_URL is not set)",
		"https://api.mirabase.io":        "Mirabase Cloud",
		"https://lin:secret@example.com": "MIRABASE_API_URL is not valid",
		moved.URL:                        "self-hosted, engine did not answer",
	} {
		t.Setenv("MIRABASE_API_URL", base)
		if got := serverFact(context.Background()); got != want {
			t.Errorf("%q gives %q, want %q", base, got, want)
		}
	}
}

func TestFeedbackCommandLine(t *testing.T) {
	var out, notes bytes.Buffer
	err := cmdFeedback(context.Background(), []string{"extra"}, nil, &out, &notes)
	var usage usageError
	if !errors.As(err, &usage) || out.Len() != 0 {
		t.Fatalf("error %v, output %q", err, out.String())
	}
	if err := cmdFeedback(context.Background(), []string{"--log", filepath.Join(t.TempDir(), "none")}, nil, &out, &notes); err == nil || out.Len() != 0 {
		t.Fatalf("a log that is not there: error %v, output %q", err, out.String())
	}
}

// A crash prints the stack and the form, without credentials, and keeps Go's exit code.
func TestPanicNamesTheForm(t *testing.T) {
	if os.Getenv("MIRABASE_TEST_PANIC") == "1" {
		defer reportPanic()
		panic("with mb_live_abcdef123456")
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestPanicNamesTheForm$")
	cmd.Env = append(os.Environ(), "MIRABASE_TEST_PANIC=1")
	raw, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 2 {
		t.Fatalf("exit %v\n%s", err, raw)
	}
	out := string(raw)
	if !strings.Contains(out, "goroutine") || !strings.Contains(out, "error+panic") || strings.Contains(out, "mb_live_") {
		t.Fatalf("printed\n%s", out)
	}
}
