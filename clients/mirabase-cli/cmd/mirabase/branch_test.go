package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
)

func TestBranchUnknownSubcommandWithoutSpaceOrAPIKey(t *testing.T) {
	t.Setenv("MIRABASE_SPACE", "")
	t.Setenv("MIRABASE_API_KEY", "")

	err := cmdBranch(context.Background(), []string{"bogus"})

	if err == nil {
		t.Fatal("expected an error for unknown subcommand")
	}

	if !strings.Contains(err.Error(), "bogus") {
		t.Errorf("error should name the unknown subcommand: %v", err)
	}

	if !strings.Contains(err.Error(), branchUsage) {
		t.Errorf("error should include branch usage: %v", err)
	}

	if strings.Contains(err.Error(), "--space is required") {
		t.Errorf("should report unknown subcommand before checking space: %v", err)
	}
}

func TestBranchValidSubcommandsPassValidation(t *testing.T) {
	t.Setenv("MIRABASE_SPACE", "")
	t.Setenv("MIRABASE_API_KEY", "")

	var branchCommand *command

	for i := range commands {
		if commands[i].name == "branch" {
			branchCommand = &commands[i]
			break
		}
	}

	if branchCommand == nil {
		t.Fatal("branch command not found in commands table")
	}

	for _, sub := range branchCommand.sub {
		t.Run(sub, func(t *testing.T) {
			err := cmdBranch(context.Background(), []string{sub})

			if err == nil {
				t.Fatal("expected an error because Space is missing")
			}

			if !strings.Contains(err.Error(), "--space is required") {
				t.Errorf("expected subcommand %q to pass validation and reach Space check, got: %v", sub, err)
			}
		})
	}
}

func TestBranchUnknownSubcommandWithSpaceWithoutAPIKey(t *testing.T) {
	t.Setenv("MIRABASE_SPACE", "x")
	t.Setenv("MIRABASE_API_KEY", "")

	err := cmdBranch(context.Background(), []string{"bogus"})

	if err == nil {
		t.Fatal("expected an error for unknown subcommand")
	}

	if !strings.Contains(err.Error(), "bogus") {
		t.Errorf("error should name the unknown subcommand: %v", err)
	}

	if strings.Contains(strings.ToLower(err.Error()), "api key") {
		t.Errorf("should report unknown subcommand before checking API key: %v", err)
	}
}

func TestWriteDiff(t *testing.T) {
	entries := []api.DiffEntry{
		{Change: "modified", Path: "/a\x1b[2K\nadded /b.md", UnifiedDiff: "@@ -1 +1 @@\r\n-\told\x1b]52;c;eA==\x07\r\n+\tnew \u009b1m\u202e 中文\n"},
		{Change: "deleted", Path: "/c.md"},
	}

	var raw strings.Builder
	writeDiff(&raw, entries, false)
	if want := "modified /a\x1b[2K\nadded /b.md\n" + entries[0].UnifiedDiff + "\ndeleted /c.md\n"; raw.String() != want {
		t.Errorf("redirected: got %q, want %q", raw.String(), want)
	}

	var shown strings.Builder
	writeDiff(&shown, entries, true)
	if want := "modified /a [2K added /b.md\n@@ -1 +1 @@ \n-\told ]52;c;eA==  \n+\tnew  1m  中文\n\ndeleted /c.md\n"; shown.String() != want {
		t.Errorf("terminal: got %q, want %q", shown.String(), want)
	}
}

// Every other subcommand prints JSON: the same document, with the characters that act on a terminal escaped.
func TestBranchOutputOnTerminal(t *testing.T) {
	answering(t, func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		if strings.HasSuffix(r.URL.Path, "/merge") {
			w.WriteHeader(http.StatusConflict)
			fmt.Fprint(w, "{\"error\":{\"code\":\"merge_conflict\",\"message\":\"refused\"},\"conflicts\":[\"/a\u009b1m\u202e\x1b[2K 中文\"]}")
			return
		}
		fmt.Fprint(w, `{"id":"b1","name":"work\u009b1m\u202e 中文"}`)
	})

	var err error
	out := captureStdout(t, func() { err = cmdBranch(context.Background(), []string{"get", "b1", "--space", "s"}) })
	if err != nil {
		t.Fatal(err)
	}
	noControls(t, out)
	var branch struct{ Name string }
	if json.Unmarshal([]byte(out), &branch) != nil || branch.Name != "work\u009b1m\u202e 中文" {
		t.Errorf("the document changed: %q", out)
	}

	stderr := os.Stderr
	t.Cleanup(func() { os.Stderr = stderr })
	shown := captureStdout(t, func() {
		os.Stderr = os.Stdout
		err = cmdBranch(context.Background(), []string{"merge", "b1", "--message", "m", "--space", "s"})
		os.Stderr = stderr
	})
	if err == nil {
		t.Fatal("a refused merge must fail")
	}
	noControls(t, shown)
	if !strings.Contains(shown, "merge_conflict") || !strings.Contains(shown, "中文") {
		t.Errorf("the conflicts are missing: %q", shown)
	}
}
