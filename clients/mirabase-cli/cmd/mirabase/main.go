// Command mirabase is the Mirabase command-line client.
package main

import (
	"cmp"
	"context"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/ignore"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/logx"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/syncer"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
)

// version is set by release builds with -ldflags "-X main.version=<version>". go install name@version leaves it
// alone and moduleVersion takes the version from the build info; a build in a checkout reports dev.
var version = "dev"

// Exit codes of drain.
const (
	exitOK          = 0
	exitFailed      = 1 // the server refused a write, sync could not sync a path, or authentication was refused
	exitTimeout     = 2 // --timeout elapsed before everything was uploaded
	exitOverwritten = 3 // everything uploaded, but another machine overwrote a write made here, or sync kept a conflict copy
)

const usage = `Usage:
  mirabase ls [path] --space s [-R] [--long] [--json]         list a directory of main
  mirabase cat <path> --space s [--text [--offset N]]         write a file of main, or a part of its text, to standard output
  mirabase pull <dir> --space s [--path /sub] [--force]       download main, or one directory of it, into <dir>
  mirabase connect <host> [--project] [--tools lean|full]     add this server's MCP endpoint to an agent host
  mirabase web [--addr 127.0.0.1:4011] [--open] [--classic]   start the console in the browser, on this machine only
  mirabase mount <dir> --space s [--branch b] [--read-only]   mount with FUSE; creates a branch when --branch is omitted
  mirabase sync <dir> --space s [--branch b] [--once]         without FUSE: pull, watch and push
                 [--once --merge --message m]                 and merge into main when everything is uploaded
  mirabase unmount <dir>                                      unmount a directory mounted with mount
  mirabase drain [dir] [--timeout 5m] [--ack]                 wait until every local write is uploaded
  mirabase branch create|list|get|rename|extend|diff|checkpoint|checkpoints|rollback|merge|abandon
  mirabase git save|restore|worktree
  mirabase space list|create|rename|delete|access             manage Spaces and who can use them
  mirabase key list|narrow|revoke                             manage access keys
  mirabase team add <name> --space s[,s2] --out <file>        an access key for a team member, in a file for them
  mirabase completion bash|zsh|fish                           print a shell completion script
  mirabase version

Environment: MIRABASE_API_KEY (required), MIRABASE_API_URL (default ` + api.DefaultBaseURL + `),
MIRABASE_SPACE, MIRABASE_STATE_DIR. Mirabase Cloud keys come from https://console.mirabase.io; on a self-hosted
server, set MIRABASE_API_URL and create a key with POST /v2/api-keys (docs/mcp.md).

ls, cat and pull read main and create no branch: a key that can only read is enough. connect and completion need no key.
sync and mount work on a branch (they create one without --branch); main changes only after branch merge.
space, key and team use a management key instead: MIRABASE_MANAGEMENT_KEY, or a file named with --key-file. It cannot
read or write content.
Run mirabase <command> --help for a command's flags.

drain exit codes: 0 everything uploaded; 1 the server refused a write, sync could not sync a path, nothing could be
sent, or authentication was refused; 2 timed out; 3 a write made here was overwritten by another machine, or a file changed on both sides and sync kept both
(yours as "name (conflict host time).ext"). Reports are kept until --ack.`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	if info, ok := debug.ReadBuildInfo(); ok {
		if v, found := moduleVersion(version, info, ok); found {
			version = v
		}
	}
	api.Version = version
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var err error
	code := 0
	args := os.Args[2:]
	switch os.Args[1] {
	case "ls":
		err = cmdLs(ctx, args)
	case "cat":
		err = cmdCat(ctx, args)
	case "pull":
		code, err = cmdPull(ctx, args)
	case "connect":
		code, err = cmdConnect(args)
	case "web":
		err = cmdWeb(ctx, args)
	case "mount":
		err = cmdMount(ctx, args)
	case "unmount":
		err = cmdUnmount(args)
	case "sync":
		code, err = cmdSync(ctx, args)
	case "drain":
		code, err = cmdDrain(ctx, args)
	case "branch":
		err = cmdBranch(ctx, args)
	case "git":
		err = cmdGit(ctx, args)
	case "space":
		err = cmdSpace(ctx, args)
	case "key":
		err = cmdKey(ctx, args)
	case "team":
		err = cmdTeam(ctx, args)
	case "completion":
		code, err = cmdCompletion(args, os.Stdout)
	case "version", "--version":
		fmt.Println("mirabase " + version)
	case "help", "-h", "--help":
		fmt.Println(usage)
	default:
		fmt.Fprintf(os.Stderr, "mirabase: unknown command %q\n\n%s\n", os.Args[1], usage)
		os.Exit(2)
	}
	if err != nil {
		logx.Printf("mirabase: %v", err)
	}
	os.Exit(exitCode(err, code))
}

// exitCode is the process's exit code: the command's own, 2 for a command line that cannot be run as written, and 1
// for any other error a command returned without a code.
func exitCode(err error, code int) int {
	var usage usageError
	switch {
	case errors.As(err, &usage):
		return 2
	case err != nil && code == 0:
		return 1
	}
	return code
}

// setUsage makes --help print the command's usage line before its flags.
func setUsage(fs *flag.FlagSet, line string) {
	fs.Usage = func() {
		fmt.Fprintf(fs.Output(), "%s\n\nFlags:\n", line)
		fs.PrintDefaults()
	}
}

// isHelp reports whether args ask for help.
func isHelp(args []string) bool {
	return len(args) > 0 && (args[0] == "-h" || args[0] == "--help" || args[0] == "help")
}

// parseFlags allows flags after positional arguments: mirabase mount /mnt --space s.
func parseFlags(fs *flag.FlagSet, args []string) []string {
	var pos []string
	for {
		if err := fs.Parse(args); err != nil {
			os.Exit(2)
		}
		rest := fs.Args()
		if len(rest) == 0 {
			return pos
		}
		pos = append(pos, rest[0])
		args = rest[1:]
	}
}

func envDefault(k string) string { return os.Getenv(k) }

type wsOpts struct {
	dir, space, branch, mode string
	client                   *api.Client
	// reopen opens a new branch when the one the directory was last used with is merged, instead of asking for another.
	// openState then holds the state directory while it works.
	reopen bool
}

func openState(ctx context.Context, o wsOpts) (*workspace.Meta, string, error) {
	abs, err := filepath.Abs(o.dir)
	if err != nil {
		return nil, "", err
	}
	root, err := workspace.StateRoot()
	if err != nil {
		return nil, "", err
	}
	id := workspace.StateID(abs, o.space, o.client.BaseURL)
	sd := workspace.StateDir(root, id)
	if o.reopen {
		// The branch is replaced below without anybody asking for it. Another process that has the directory open must
		// not lose its state, and what it leaves must be read after it ended.
		release, err := workspace.Lock(sd)
		if err != nil {
			return nil, "", err
		}
		defer release()
	}
	m, err := workspace.LoadMeta(sd)
	if err != nil {
		m = &workspace.Meta{ID: id, Dir: abs, Space: o.space, APIURL: o.client.BaseURL, Mode: o.mode}
	}
	if m.Instance == "" {
		m.Instance = workspace.NewInstance()
		// Persist before creating the branch: a retry after a crash reuses the idempotency key and does not create a
		// second branch.
		if err := workspace.SaveMeta(sd, m); err != nil {
			return nil, "", err
		}
	}
	want := o.branch
	if want == "" {
		// By its id: the name can belong to another branch by now.
		want = cmp.Or(m.BranchID, m.Branch)
	}
	again := false
	if o.reopen && o.branch == "" && want != "" {
		if again, err = lastIsMerged(ctx, o, m); err != nil {
			return nil, "", err
		}
	}
	var b *api.Branch
	if want == "" || again {
		host, _ := os.Hostname()
		name := fmt.Sprintf("%s-%s-%s", o.mode, sanitize(host), time.Now().UTC().Format("20060102-150405"))
		key := "mb-branch-" + m.Instance
		if again {
			// The key of the first branch would be answered with that branch, for a day. The instance tells apart two
			// directories that a schedule starts in the same second.
			name, key = name+"-"+m.Instance[:min(6, len(m.Instance))], randKey("mb-branch-")
		}
		b, err = o.client.CreateBranch(ctx, o.space, api.CreateBranchRequest{Name: name}, key)
		if err != nil {
			return nil, "", fmt.Errorf("create branch: %w", err)
		}
		want = b.ID
		logx.Printf("created branch %s (%s)", b.Name, b.ID)
	} else {
		b, err = o.client.GetBranch(ctx, o.space, want)
		if o.branch == "" {
			if state := lostState(sd, m, b, err); state != "" {
				return nil, "", fmt.Errorf("the branch %s, which this directory was last used with, %s. Nothing was changed. Name another one with --branch; mirabase branch create <name> --space %s opens one",
					branchLabel(m), state, pathkey.ShellQuote(o.space))
			}
		}
		if err != nil {
			return nil, "", fmt.Errorf("read branch %s: %w", want, err)
		}
	}
	if m.Branch != "" && m.Mode != o.mode {
		if n, err := workspaceHasPending(sd); err == nil && n > 0 {
			return nil, "", fmt.Errorf("%d writes of mirabase %s in this directory are not yet uploaded; run drain first", n, m.Mode)
		}
	}
	if m.Branch != "" && m.BranchID != b.ID {
		if err := leaveBranch(ctx, o, sd, m, b); err != nil {
			return nil, "", err
		}
	}
	if m.Branch == "" {
		// A drain before the first sync had its branch has left a place in the change feed of main.
		if err := workspace.ResetBranchState(sd); err != nil {
			return nil, "", err
		}
	}
	if o.branch != "" || m.Branch == "" || again {
		m.Branch = want
	}
	m.BranchID, m.Mode = b.ID, o.mode
	if err := workspace.SaveMeta(sd, m); err != nil {
		return nil, "", err
	}
	return m, sd, nil
}

// lastIsMerged reports whether the branch the directory was last used with is merged: by sync --merge here, which the state
// directory keeps because the server removes a merged branch after some days, or by somebody else.
func lastIsMerged(ctx context.Context, o wsOpts, m *workspace.Meta) (bool, error) {
	if m.BranchID == "" {
		return false, nil
	}
	if m.MergedID == m.BranchID {
		return true, nil
	}
	b, err := o.client.GetBranch(ctx, o.space, m.BranchID)
	switch {
	case api.StatusOf(err) == http.StatusNotFound:
		return false, nil
	case err != nil:
		return false, fmt.Errorf("read branch %s: %w", m.BranchID, err)
	}
	return b.ID == m.BranchID && b.State == "merged", nil
}

// branchLabel is what the branch was given by, and its id if that is something else.
func branchLabel(m *workspace.Meta) string {
	if m.BranchID == "" || m.BranchID == m.Branch {
		return m.Branch
	}
	return m.Branch + " (" + m.BranchID + ")"
}

// lostState says what became of the branch of a directory that can no longer be used, and "" for one that can. b and err
// are the server's answer to the id the state directory has, or to the name when it has no id.
func lostState(sd string, m *workspace.Meta, b *api.Branch, err error) string {
	switch {
	case api.StatusOf(err) == http.StatusNotFound && m.BranchID == "":
		// The server finds a branch by its name only while it is active.
		return "is merged, abandoned or no longer on the server"
	case api.StatusOf(err) == http.StatusNotFound:
		return "is no longer on the server"
	case err != nil:
		return ""
	case b.ID != cmp.Or(m.BranchID, m.Branch) && newerThanSync(sd, b):
		return "is gone, and its name belongs to another branch now"
	case b.State != "active":
		return "is " + b.State
	}
	return ""
}

// leaveBranch prepares the state directory for the branch to, when it was not the one used last. The id decides, not
// what --branch says: the server gives the name of a branch that is merged or abandoned to the next one.
func leaveBranch(ctx context.Context, o wsOpts, sd string, m *workspace.Meta, to *api.Branch) error {
	last := m.BranchID
	if last == "" {
		// Written by a version that did not keep the id.
		last = m.Branch
	}
	from, err := o.client.GetBranch(ctx, o.space, last)
	if err != nil {
		if api.StatusOf(err) != http.StatusNotFound {
			return fmt.Errorf("read the previous branch %s: %w", last, err)
		}
		from = nil
	}
	if from != nil && from.ID != last && newerThanSync(sd, from) {
		// The name was given to another branch since the last sync.
		from = nil
	}
	if from != nil && from.ID == to.ID {
		return nil
	}
	// The journal belongs to the previous branch and must not be mixed.
	if n, err := workspaceHasPending(sd); err == nil && n > 0 {
		// A branch that is not active takes no more writes. What sync queued is in the directory too, and the next scan
		// finds it there; what a mount queued is only in the journal.
		if o.mode != "sync" || m.Mode != "sync" || from != nil && from.State == "active" {
			return fmt.Errorf("%d writes in this directory are not yet uploaded to branch %s; run drain first", n, m.Branch)
		}
		drop := workspace.DropPending
		if o.reopen {
			drop = workspace.DropPendingLocked
		}
		if err := drop(sd); err != nil {
			return fmt.Errorf("forget the writes for the previous branch %s: %w", m.Branch, err)
		}
		logx.Printf("the previous branch %s takes no more writes, and %d were not uploaded to it: what is in this directory now goes to the branch %s, and a file deleted here can come back", branchLabel(m), n, to.ID)
	}
	if from == nil && last == m.MergedID {
		// The server has removed it, but it was merged from here: main had all of it.
		from = &api.Branch{ID: last, State: "merged"}
	}
	if err := forgetLostBranch(o, sd, from); err != nil {
		return err
	}
	return workspace.ResetBranchState(sd)
}

// newerThanSync reports whether the branch was opened after the last sync of the directory, or that cannot be told.
func newerThanSync(sd string, b *api.Branch) bool {
	fi, err := os.Stat(filepath.Join(sd, syncer.ManifestFile))
	if err != nil {
		// A mount has no manifest.
		if fi, err = os.Stat(filepath.Join(sd, "state.json")); err != nil {
			return false
		}
	}
	created, err := time.Parse(time.RFC3339Nano, b.CreatedAt)
	return err != nil || created.After(fi.ModTime())
}

// forgetLostBranch doubts what sync knows of the directory when the previous branch was abandoned, has expired or is not
// found (nil). Its content is then perhaps only here, and must not give way to the new branch's as an unchanged copy of
// something the server has. A branch that is not found may also have been merged: the server removes a merged branch
// after some days. So the next pull asks for each path whether the server has what was synced.
func forgetLostBranch(o wsOpts, sd string, from *api.Branch) error {
	switch {
	case from != nil && from.State == "active":
		if o.mode == "sync" {
			logx.Printf("the previous branch %s (%s) is not merged: files that are only there leave this directory, and `mirabase sync %s --space %s --branch %s` brings them back while the branch exists",
				from.Name, from.ID, pathkey.ShellQuote(o.dir), pathkey.ShellQuote(o.space), pathkey.ShellQuote(from.ID))
		}
		return nil
	case from != nil && from.State == "merged":
		return syncer.MarkLinksUnsure(sd)
	}
	return syncer.MarkUnsure(sd)
}

func forgetManifest(sd string) error {
	for _, name := range []string{syncer.ManifestFile, syncer.RulesFile} {
		if err := os.Remove(filepath.Join(sd, name)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

func sanitize(s string) string {
	return strings.Map(func(r rune) rune {
		if r == '/' || r == ' ' {
			return '-'
		}
		return r
	}, s)
}

func noticeIgnored() {
	logx.Printf("kept in the local cache only, never uploaded: %s, and likely secrets: %s. Edit %s to change this, except for .git (a line !.env uploads .env).",
		ignore.DefaultsSummary, ignore.SecretsSummary, ignore.FileName)
}

const unmountUsage = "Usage: mirabase unmount <dir>\n\nUnmount a directory mounted with mirabase mount."

func cmdUnmount(args []string) error {
	// Only the flags ask for help: <dir> is a path, so "unmount help" unmounts ./help, as "mount help" mounts it.
	if len(args) == 1 && (args[0] == "--help" || args[0] == "-h") {
		fmt.Println(unmountUsage)
		return nil
	}
	if len(args) != 1 {
		return usageError{errors.New("usage: mirabase unmount <dir>")}
	}
	return unmount(args[0])
}

// workspaceDirHelp says how a local directory maps to a Space and when its changes reach main; sync and mount share it.
const workspaceDirHelp = "<dir> is the root (/) of the Space: <dir>/a/b.md is /a/b.md. Changes go to the branch; main changes\nonly after mirabase branch merge."

const syncSynopsis = "mirabase sync <dir> --space s [--branch b] [--once [--merge --message m [--max-delete n]]]"

const syncUsage = "Usage: " + syncSynopsis + "\n\nPull the branch into <dir>, then watch both sides and push local changes.\n" + workspaceDirHelp + "\nWith --once, upload, report what was uploaded, left unchanged, deleted and left out by .mirabaseignore, and print\nthe command that merges the branch. Example:\n  mirabase sync ./notes --space default --once\n" + mergeHelp

func cmdSync(ctx context.Context, args []string) (int, error) {
	fs := flag.NewFlagSet("sync", flag.ExitOnError)
	space := fs.String("space", envDefault("MIRABASE_SPACE"), "Space id, ext:<id> or default (env MIRABASE_SPACE)")
	branch := fs.String("branch", "", "branch to sync with, by id or name; without it the one <dir> was last used with, or a new one")
	once := fs.Bool("once", false, "sync once and exit when everything is uploaded; exit codes as for drain")
	merge := fs.Bool("merge", false, "with --once: merge the branch into main when everything is uploaded")
	message := fs.String("message", "", "with --merge: merge message (required)")
	maxDelete := noMaxDelete
	fs.Func("max-delete", "with --merge: the `number` of files the run may delete; without it, up to half of them", func(s string) error {
		n, err := strconv.ParseUint(s, 10, 31)
		maxDelete = int(n)
		return err
	})
	setUsage(fs, syncUsage)
	pos := parseFlags(fs, args)
	if len(pos) != 1 || *space == "" {
		return 2, errors.New("usage: " + syncSynopsis)
	}
	if err := checkMergeFlags(*once, *merge, *message, maxDelete); err != nil {
		return 2, err
	}
	c, err := api.FromEnv()
	if err != nil {
		return 1, err
	}
	_, statErr := os.Stat(pos[0])
	if err := os.MkdirAll(pos[0], 0o755); err != nil {
		return 1, err
	}
	m, sd, err := openState(ctx, wsOpts{dir: pos[0], space: *space, branch: *branch, mode: "sync", client: c, reopen: *merge})
	if err != nil {
		return 1, err
	}
	w, err := workspace.Open(workspace.Config{API: c, Meta: m, StateDir: sd, RevalidateTTL: revalidateTTL()})
	if err != nil {
		return 1, err
	}
	defer w.Close()
	if errors.Is(statErr, os.ErrNotExist) && *merge {
		if err := checkNotNew(sd, m.Dir); err != nil {
			return 1, err
		}
	} else if errors.Is(statErr, os.ErrNotExist) {
		// The directory was not there, as with a disk that is not mounted. That is not a deletion of every file in it:
		// the branch is downloaded again.
		if err := forgetManifest(sd); err != nil {
			return 1, err
		}
	}
	noticeIgnored()
	// A directory given by a symbolic link is the one the link leads to. The state stays under the name it was given by.
	root, err := filepath.EvalSymlinks(m.Dir)
	if err != nil {
		return 1, err
	}
	if *merge {
		if err := checkStillThere(sd, root, maxDelete); err != nil {
			return 1, err
		}
	}
	s := newSyncer(w, root, sd)
	if err := w.Start(ctx); err != nil {
		return 1, err
	}
	if err := s.Cycle(ctx); err != nil {
		return 1, err
	}
	s.WriteMemory(ctx)
	if *once {
		res := w.Drain(ctx, false)
		code := report(res)
		if *merge {
			return mergeSynced(ctx, c, syncRun{stats: s.Stats(), res: res, code: code, meta: m, stateDir: sd, maxDelete: maxDelete}, *message)
		}
		for _, line := range syncSummary(s.Stats(), res, m) {
			fmt.Println(line)
		}
		return code, nil
	}
	logx.Printf("syncing %s <-> branch %s", m.Dir, m.Branch)
	if err := s.Run(ctx); err != nil && !errors.Is(err, context.Canceled) {
		return 1, err
	}
	return 0, nil
}

func revalidateTTL() time.Duration {
	if s := os.Getenv("MIRABASE_REVALIDATE_TTL"); s != "" {
		if d, err := time.ParseDuration(s); err == nil {
			return d
		}
	}
	return 100 * time.Millisecond
}

func cmdDrain(ctx context.Context, args []string) (int, error) {
	fs := flag.NewFlagSet("drain", flag.ExitOnError)
	timeout := fs.Duration("timeout", 0, "maximum wait; 0 waits forever")
	ack := fs.Bool("ack", false, "clear the failure and overwrite records after reporting; if <dir> or its branch is gone, also forget the writes that wait")
	setUsage(fs, "Usage: mirabase drain [dir] [--timeout 5m] [--ack]\n\nWait until every local write of <dir> (or of every workspace) is uploaded.\nWhen writes of mirabase sync wait and it is not running, drain syncs <dir> once: it uploads what <dir> holds and\nits rules allow now, and also downloads what changed in the Space.\nExit codes: 0 everything uploaded; 1 the server refused a write, sync could not sync a path, nothing could be\nsent, or authentication was refused; 2 timed out; 3 a write made here was overwritten by another machine, or sync kept a\nconflict copy. sync keeps a file it could not upload and names it here until it is uploaded; a running\nmirabase sync sends it again on drain, otherwise start sync again.")
	pos := parseFlags(fs, args)
	if len(pos) > 1 {
		return 0, usageError{fmt.Errorf("unexpected argument %q\n\nUsage: mirabase drain [dir] [--timeout 5m] [--ack]", pos[1])}
	}
	root, err := workspace.StateRoot()
	if err != nil {
		return 1, err
	}
	states, err := workspace.ListStates(root)
	if err != nil {
		return 1, err
	}
	want := ""
	if len(pos) > 0 {
		if want, err = filepath.Abs(pos[0]); err != nil {
			return 1, err
		}
	}
	code := exitOK
	found := false
	for _, sd := range states {
		m, err := workspace.LoadMeta(sd)
		if err != nil || (want != "" && m.Dir != want) {
			continue
		}
		found = true
		res, err := drainOne(ctx, sd, m, *timeout, *ack)
		if err != nil {
			logx.Printf("%s: %v", m.Dir, err)
			code = max(code, exitFailed)
			continue
		}
		fmt.Printf("%s:\n", m.Dir)
		c := report(*res)
		// A failure outranks every other code; otherwise the highest wins.
		if code != exitFailed && (c == exitFailed || c > code) {
			code = c
		}
	}
	if want != "" && !found {
		return 1, fmt.Errorf("no workspace for %s", want)
	}
	return code, nil
}

func drainOne(ctx context.Context, sd string, m *workspace.Meta, timeout time.Duration, ack bool) (*workspace.DrainResult, error) {
	req := workspace.DrainRequest{Cmd: "drain", TimeoutMs: timeout.Milliseconds(), Ack: ack}
	if res, err := workspace.DialDrain(sd, req); err == nil {
		return res, nil
	}
	c, err := clientFor(m)
	if err != nil {
		return nil, err
	}
	w, err := workspace.Open(workspace.Config{API: c, Meta: m, StateDir: sd})
	if errors.Is(err, workspace.ErrBusy) {
		// The long-running process has not opened its socket yet, or is exiting. Wait and ask once more.
		time.Sleep(time.Second)
		return workspace.DialDrain(sd, req)
	}
	if err != nil {
		return nil, err
	}
	defer w.Close()
	dctx := ctx
	if timeout > 0 {
		var cancel context.CancelFunc
		dctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}
	n := w.PendingCount()
	if m.Mode != "sync" || n == 0 {
		w.StartHeadless()
		res := w.Drain(dctx, ack)
		return &res, nil
	}
	// The writes go as a run of sync sends them: by what the directory holds and its rules say now.
	root, err := filepath.EvalSymlinks(m.Dir)
	if err == nil {
		s := newSyncer(w, root, sd)
		if err = startWaiting(dctx, w); err == nil {
			err = s.Cycle(dctx)
		}
	}
	gone := errors.Is(err, os.ErrNotExist) || api.StatusOf(err) == http.StatusNotFound
	switch {
	case err == nil:
	case dctx.Err() != nil && ctx.Err() == nil:
		return &workspace.DrainResult{Pending: n, TimedOut: true, Blocked: "last failure: " + err.Error()}, nil
	case gone && ack:
		if _, err := w.CancelQueued(func(*journal.Op) bool { return true }); err != nil {
			return nil, err
		}
		logx.Printf("%s: %d waiting writes are forgotten. What is in the directory is synced again by the next mirabase sync", m.Dir, n)
	case gone:
		return nil, fmt.Errorf("%d writes wait and nothing was sent: %w. Connect the disk or put the directory back; if the directory or its branch is gone for good, `mirabase drain %s --ack` forgets them", n, err, pathkey.ShellQuote(m.Dir))
	default:
		return nil, fmt.Errorf("%d writes wait and nothing was sent: %w", n, err)
	}
	res := w.Drain(dctx, ack)
	return &res, nil
}

// startWaiting starts w, and waits for a server that does not answer.
func startWaiting(ctx context.Context, w *workspace.Workspace) error {
	for wait := time.Second; ; wait = min(2*wait, 30*time.Second) {
		err := w.Start(ctx)
		if err == nil || !api.Retryable(err) {
			return err
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(api.Spread(wait)):
		}
	}
}

func clientFor(m *workspace.Meta) (*api.Client, error) {
	key := api.EnvAPIKey()
	if key == "" {
		return nil, errors.New("MIRABASE_API_KEY is not set: export a key (Mirabase Cloud: https://console.mirabase.io; self-hosted: POST /v2/api-keys, see docs/mcp.md)")
	}
	if err := api.RefuseManagementKey(key); err != nil {
		return nil, err
	}
	base, saved := api.EnvBaseURL(), false
	if base == "" {
		base, saved = m.APIURL, true
	}
	// The rule FromEnv applies. The saved address was checked when the workspace started, but the file can be edited
	// by hand, so it is checked again before the key and the queued files go there.
	if err := api.CheckBaseURL(base); err != nil {
		if saved {
			// drain's log line already names the directory, and MIRABASE_API_URL is unset here: name the saved address.
			why := strings.TrimPrefix(err.Error(), "MIRABASE_API_URL ")
			return nil, fmt.Errorf("the address saved with the workspace %s; to drain it, set MIRABASE_API_URL to the server's https address", why)
		}
		return nil, err
	}
	return api.New(base, key), nil
}

func report(r workspace.DrainResult) int {
	code := exitOK
	for _, f := range r.Failed {
		fmt.Printf("  failed %s %s: %s\n", f.Op.Kind, f.Op.Path, f.Reason)
		code = exitFailed
	}
	for _, n := range r.NotSynced {
		fmt.Printf("  not synced %s: %s\n", pathkey.Display(n.Path), n.Reason)
		code = exitFailed
	}
	for _, o := range r.Overwritten {
		fmt.Printf("  overwritten %s: your write %s was replaced by another machine (%s %s)\n", o.Path, o.OwnETag, o.Op, o.By)
		if code == exitOK {
			code = exitOverwritten
		}
	}
	for _, c := range r.Conflicts {
		fmt.Printf("  conflict %s: differs here and on the server; the server's version is at %s, yours at %s\n", c.Path, c.Path, c.Copy)
		if code == exitOK {
			code = exitOverwritten
		}
	}
	if r.Blocked != "" {
		fmt.Printf("  blocked: %s\n", logx.Redact(r.Blocked))
		if r.Pending == 0 && !r.TimedOut {
			code = exitFailed
		}
	}
	if r.FeedError != "" {
		fmt.Printf("  the change feed was not read to its head; overwrites are unconfirmed: %s\n", r.FeedError)
		if code == exitOK {
			code = exitTimeout
		}
	}
	switch {
	case r.TimedOut:
		if r.Pending > 0 {
			fmt.Printf("  %d writes not yet uploaded\n", r.Pending)
		}
		if code == exitOK {
			code = exitTimeout
		}
	case r.Pending > 0:
		fmt.Printf("  %d writes not yet uploaded\n", r.Pending)
		code = exitFailed
	case code == exitOK:
		fmt.Println("  everything uploaded")
	}
	return code
}
