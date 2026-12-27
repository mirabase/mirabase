package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
)

// exitNotAMemory is remember's exit code when the statement was stored as a note only.
const exitNotAMemory = 3

type rememberOpts struct {
	text, space, scope, kind string
	json                     bool
}

const rememberUsage = "Usage: mirabase remember <sentence>|- --space s [--scope project|agent|account] [--kind decision] [--json]"

func parseRemember(args []string, stdin io.Reader) (rememberOpts, error) {
	fs := flag.NewFlagSet("remember", flag.ExitOnError)
	o := rememberOpts{}
	fs.StringVar(&o.space, "space", envDefault("MIRABASE_SPACE"), spaceHelp)
	fs.StringVar(&o.scope, "scope", "project", "project: for everyone in the Space; agent: only for the agent this key belongs to; account: about you, in every Space")
	fs.StringVar(&o.kind, "kind", "", "preference, decision (default) or progress; with --scope account: role, project, commitment, preference, person, fact (default) or episode_summary")
	fs.BoolVar(&o.json, "json", false, "print the result as one JSON object")
	setUsage(fs, rememberUsage+`

Store one sentence as a memory, up to 2000 characters. - reads it from standard input. The receipt says where the memory
was stored, which similar memories are already there, and how to undo it.
With --scope project, a key that may not confirm memories, such as that of an agent in proposal mode, sends the
sentence for approval instead: the memory counts once someone confirms it on the Memory page of the console.
Exit codes: 0 stored, already there, or sent for approval; 3 stored as a note only, because the server makes no memories
from notes; 1 any other failure; 2 a wrong command line. Examples:
  mirabase remember "We ship on Fridays." --space default
  git log -1 --format=%s | mirabase remember - --space ext:web --kind progress`)
	pos := parseFlags(fs, args)
	wrong := func(err error) (rememberOpts, error) {
		return o, usageError{fmt.Errorf("%s\n%w", rememberUsage, err)}
	}
	spaceGiven := false
	fs.Visit(func(f *flag.Flag) { spaceGiven = spaceGiven || f.Name == "space" })
	switch {
	case !oneOf(o.scope, "project", "agent", "account"):
		return wrong(errors.New("--scope is project, agent or account"))
	case o.scope == "account" && spaceGiven:
		return wrong(errors.New("a memory with --scope account belongs to no Space: leave out --space"))
	case o.scope == "account":
		o.space = ""
	case o.space == "":
		return wrong(errors.New("--space (or MIRABASE_SPACE) is required"))
	}
	if o.kind == "" {
		o.kind = "decision"
		if o.scope == "account" {
			o.kind = "fact"
		}
	}
	if len(pos) == 1 && pos[0] == "-" {
		// The longest sentence takes 4 bytes a character; a byte more shows that there is more to read.
		raw, err := io.ReadAll(io.LimitReader(stdin, 4*api.MemoryChars+1))
		if err != nil {
			return o, fmt.Errorf("standard input: %w", err)
		}
		if len(raw) > 4*api.MemoryChars {
			return wrong(fmt.Errorf("the sentence is longer than %d characters", api.MemoryChars))
		}
		if strings.TrimSpace(string(raw)) == "" {
			return wrong(errors.New("standard input was empty"))
		}
		pos = []string{string(raw)}
	}
	var err error
	if o.text, err = oneText(pos, "sentence", api.MemoryChars); err != nil {
		return wrong(err)
	}
	return o, nil
}

func cmdRemember(ctx context.Context, args []string) (int, error) {
	o, err := parseRemember(args, os.Stdin)
	if err != nil {
		return 0, err
	}
	c, err := api.FromEnv()
	if err != nil {
		return 1, err
	}
	return withOutput(os.Stdout, func(w io.Writer) (int, error) { return runRemember(ctx, c, w, o) })
}

// remembered is what --json prints. Status is stored, already_stored, waiting_for_approval or note_only; Memory is the
// memory and Receipt the receipt of the note, each as the server sent it.
type remembered struct {
	Status  string          `json:"status"`
	Memory  json.RawMessage `json:"memory,omitempty"`
	Receipt json.RawMessage `json:"receipt,omitempty"`
}

func runRemember(ctx context.Context, c *api.Client, w io.Writer, o rememberOpts) (int, error) {
	id := workspace.NewInstance()
	in := api.CreateMemoryRequest{Scope: o.scope, SpaceID: o.space, Kind: o.kind, Text: o.text}
	memory, raw, stored, err := c.CreateMemory(ctx, in, "mb-memory-"+id)
	if o.scope == "project" && mayOnlyPropose(err) {
		return propose(ctx, c, w, o, id)
	}
	if err != nil {
		return 1, requestError(err, splitList(o.space))
	}
	status := "stored"
	switch {
	case memory.Status == "candidate":
		status = "waiting_for_approval"
	case !stored:
		status = "already_stored"
	}
	if o.json {
		return 0, printResult(w, remembered{Status: status, Memory: raw})
	}
	where := "your account, for every Space"
	if o.scope != "account" {
		where = spaceName(ctx, c, o.space, memory.SpaceID)
	}
	if o.scope == "agent" {
		where += ", for this agent only"
	}
	switch status {
	case "waiting_for_approval":
		fmt.Fprintf(w, "waiting for approval in %s: %s\n", where, cell(memory.Text))
		fmt.Fprintf(w, "memory %s, %s. It counts once someone confirms it on the Memory page of the console.\n", cell(memory.ID), cell(memory.Kind))
		return 0, nil
	case "already_stored":
		fmt.Fprintf(w, "already remembered in %s: %s\n", where, cell(memory.Text))
		fmt.Fprintf(w, "memory %s, %s. Nothing was added.\n", cell(memory.ID), cell(memory.Kind))
		return 0, nil
	}
	fmt.Fprintf(w, "remembered in %s: %s\n", where, cell(memory.Text))
	fmt.Fprintf(w, "memory %s, %s\n", cell(memory.ID), cell(memory.Kind))
	if len(memory.Similar) > 0 {
		fmt.Fprintln(w, "\nsimilar memories:")
		for _, s := range memory.Similar {
			line := []string{cell(s.ID)}
			if t, err := time.Parse(time.RFC3339Nano, s.CreatedAt); err == nil {
				line = append(line, t.UTC().Format("2006-01-02"))
			}
			if s.Author != "" {
				line = append(line, cell(s.Author))
			}
			fmt.Fprintf(w, "   %s\n      %s\n", strings.Join(line, "  "), cell(s.Text))
		}
	}
	fmt.Fprintf(w, "\nto undo within 30 minutes: POST /v2/memories/%s/undo, with a key that has memory:confirm; later, forget it on the Memory page of the console\n", cell(url.PathEscape(memory.ID)))
	return 0, nil
}

// mayOnlyPropose reports whether the server refused a memory because this key may not put one into effect: it belongs
// to an agent in proposal mode, or it lacks memory:confirm.
func mayOnlyPropose(err error) bool {
	var e *api.Error
	return errors.As(err, &e) && e.Status == 403 && (e.Code == "proposal_required" || e.RequiredCapability == "memory:confirm")
}

// propose sends the statement for approval. What it prints follows the receipt: only a server that makes memories from
// notes has something to approve.
func propose(ctx context.Context, c *api.Client, w io.Writer, o rememberOpts, id string) (int, error) {
	receipt, raw, err := c.ProposeMemory(ctx, o.space, o.text, id)
	if err != nil {
		return 1, requestError(err, splitList(o.space))
	}
	state := receipt.Memory.State
	// "ready" without a change: the server read the note and found nothing in it to remember.
	none := state == "skipped" || state == "failed" || state == "ready" && len(receipt.MemoryChanges) == 0
	status, code := "waiting_for_approval", 0
	switch {
	case none:
		status, code = "note_only", exitNotAMemory
	case onlyConfirmed(receipt.MemoryChanges):
		status = "already_stored"
	case receipt.MemoryStatus == "confirmed":
		status = "stored"
	}
	if o.json {
		return code, printResult(w, remembered{Status: status, Receipt: raw})
	}
	where := spaceName(ctx, c, o.space, "")
	if receipt.SecretsRedacted > 0 {
		defer fmt.Fprintln(w, "What looks like a password or a key was left out of what the server stored.")
	}
	switch {
	case none:
		fmt.Fprintf(w, "stored as a note in %s, not as a memory: %s\n", where, cell(o.text))
		fmt.Fprintf(w, "note %s. %s\n", cell(receipt.EntryID), noMemory(state, receipt.Memory.Reason))
		return code, nil
	case status == "already_stored":
		fmt.Fprintf(w, "already remembered in %s: %s\n", where, cell(o.text))
	case status == "stored":
		fmt.Fprintf(w, "remembered in %s: %s\n", where, cell(o.text))
	default:
		fmt.Fprintf(w, "waiting for approval in %s: %s\n", where, cell(o.text))
		fmt.Fprintln(w, "This key may only propose memories. It counts once someone confirms it on the Memory page of the console.")
	}
	for _, m := range receipt.MemoryChanges {
		fmt.Fprintf(w, "memory %s, %s (%s): %s\n", cell(m.ID), cell(m.Kind), cell(m.Status), cell(m.Text))
	}
	if state == "pending" {
		fmt.Fprintf(w, "note %s. The server is still reading it; the memory appears when that is done.\n", cell(receipt.EntryID))
	}
	return code, nil
}

// onlyConfirmed reports whether everything the server read in a note is in effect already.
func onlyConfirmed(changes []api.MemoryChange) bool {
	for _, m := range changes {
		if m.Event != "unchanged" || m.Status != "confirmed" {
			return false
		}
	}
	return len(changes) > 0
}

func noMemory(state, reason string) string {
	switch {
	case state == "failed":
		return "The server could not read it, so there is nothing to approve."
	case state == "ready" || reason == "nothing_to_distill":
		return "The server found nothing in it to remember, so there is nothing to approve."
	}
	return "This server makes no memories from notes (no model is set for it, or it is turned off), so there is nothing to approve."
}

// nameWait is how long spaceName waits for the server. A variable for tests.
var nameWait = 5 * time.Second

// spaceName names the Space a memory went to. The name is a courtesy: without it, the Space is named as it was given.
func spaceName(ctx context.Context, c *api.Client, given, id string) string {
	if id == "" {
		id = given
	}
	ctx, cancel := context.WithTimeout(ctx, nameWait)
	defer cancel()
	space, err := c.GetSpace(ctx, id)
	if err != nil || space.Name == "" {
		return "Space " + cell(given)
	}
	return fmt.Sprintf("Space %s (%s)", cell(space.Name), cell(spaceAddress(space)))
}

func printResult(w io.Writer, r remembered) error {
	doc, err := json.Marshal(r)
	if err != nil {
		return err
	}
	return printDoc(w, doc)
}
