package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/syncer"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
)

const mergeHelp = "With --merge as well, for a directory that needs no review and for scheduled runs, merge the branch into main when\neverything is uploaded. The next run opens a new branch. Nothing is merged when a file was refused, not synced,\noverwritten or kept twice, when main changed one of the files too, when a symbolic link took the place of a file, or\nwhen more than half of the files are gone, as when a disk is not connected; --max-delete n sets another limit. Leave\n--branch out: a merged branch takes no more writes. Example:\n  mirabase sync ./notes --space default --once --merge --message \"Nightly sync\""

// noMaxDelete is the value of --max-delete when it is not given.
const noMaxDelete = -1

// maxMessage is the number of characters the server takes in a merge message.
const maxMessage = 120

// checkMergeFlags checks the flags of --merge before the API key is read, and so before anything is uploaded.
func checkMergeFlags(once, merge bool, message string, maxDelete int) error {
	text := strings.Join(strings.Fields(message), " ")
	switch {
	case merge && !once:
		return usageError{errors.New("--merge needs --once")}
	case merge && text == "":
		return usageError{errors.New("--merge needs --message, which is recorded on every version the merge writes")}
	case !merge && message != "":
		return usageError{errors.New("--message needs --merge")}
	case !merge && maxDelete != noMaxDelete:
		return usageError{errors.New("--max-delete needs --merge")}
	case utf8.RuneCountInString(text) > maxMessage || strings.ContainsFunc(message, breaksLine):
		return usageError{fmt.Errorf("--message must be one line of at most %d characters, without control characters", maxMessage)}
	}
	return nil
}

// breaksLine reports whether r is a control character or ends a line, which the server refuses in a message.
func breaksLine(r rune) bool { return unicode.IsControl(r) || r == '\u2028' || r == '\u2029' }

// syncRun is what a run of sync --once ended with. code is the exit code of its report.
type syncRun struct {
	stats    syncer.Stats
	res      workspace.DrainResult
	code     int
	meta     *workspace.Meta
	stateDir string
	// maxDelete is --max-delete.
	maxDelete int
}

// mergeSynced merges the branch of a run into main, prints what it did, and returns the exit code. It merges all of the
// branch or nothing: what an earlier run left there goes along.
func mergeSynced(ctx context.Context, c *api.Client, run syncRun, message string) (int, error) {
	lines, _ := syncCounts(run.stats, run.res)
	for _, line := range lines {
		fmt.Println(line)
	}
	// By its id, as the run synced it: the name it was once given by can belong to another branch by now.
	id := run.meta.BranchID
	byID := *run.meta
	byID.Branch = id
	command := mergeCommand(&byID, message)
	why, err := notToMerge(ctx, c, run)
	if err != nil {
		return exitFailed, fmt.Errorf("not merged, the changes stay on branch %s: %w", id, err)
	}
	if why != "" {
		fmt.Printf("  not merged: %s\n  The changes are on branch %s. To merge them as they are:\n    %s\n", why, id, command)
		return max(run.code, exitFailed), nil
	}
	r, err := c.Merge(ctx, run.meta.Space, id, api.MergeRequest{Message: message, OnConflict: "abort"}, randKey("mb-merge-"))
	if status := api.StatusOf(err); err != nil && (status < 400 || status >= 500) {
		return exitFailed, fmt.Errorf("the server did not confirm the merge of branch %s, and may have done it. The next run goes on from there: %w", id, err)
	}
	if err != nil {
		explainMergeError(err, command)
		return exitFailed, fmt.Errorf("not merged, the changes stay on branch %s: %w", id, err)
	}
	merged := *run.meta
	merged.MergedID = id
	if err := workspace.SaveMeta(run.stateDir, &merged); err != nil {
		return exitFailed, fmt.Errorf("branch %s is merged, but that could not be saved: %w", id, err)
	}
	fmt.Println(mergeSummary(r))
	return exitOK, nil
}

// tooManyGone reports whether a run may not delete gone files when left files stay. A disk that is not connected leaves an
// empty directory, or one with a few new files, and that looks like a deletion of everything else.
func tooManyGone(gone, left, maxDelete int) bool {
	if maxDelete == noMaxDelete {
		return gone > left
	}
	return gone > maxDelete
}

// checkNotNew stops a run into a directory that did not exist, when files were synced with it before. Its disk may not be
// connected. A download would replace what is known of the files there, and when the disk is back they would look edited
// and undo what changed on main. The directory the run has just made is removed, so that the next run sees the same.
func checkNotNew(stateDir, dir string) error {
	synced, _, err := syncer.StillThere(stateDir, dir)
	if err != nil || synced == 0 {
		return err
	}
	if err := os.Remove(dir); err != nil {
		return err
	}
	return fmt.Errorf("%s does not exist, and %d files were synced with it before, so nothing was synced or merged. If a disk is missing, connect it. To download the files again, run this once without --merge", pathkey.Display(dir), synced)
}

// checkStillThere stops a run before it downloads, uploads or deletes anything when too many of the files synced before
// are gone from dir. The branch and the directory then need no repair when the disk is back.
func checkStillThere(stateDir, dir string, maxDelete int) error {
	synced, there, err := syncer.StillThere(stateDir, dir)
	if err != nil {
		return err
	}
	if gone := synced - there; tooManyGone(gone, there, maxDelete) {
		return fmt.Errorf("%d of the %d files synced before are no longer in %s, so nothing was synced or merged. If a disk is missing, connect it. If the files were deleted or renamed on purpose, add --max-delete %d", gone, synced, pathkey.Display(dir), gone)
	}
	return nil
}

// notToMerge says why the branch must not be merged without somebody looking at it, and "" when it can be.
func notToMerge(ctx context.Context, c *api.Client, run syncRun) (string, error) {
	m := run.meta
	if len(run.res.Conflicts)+len(run.res.Overwritten) > 0 {
		return fmt.Sprintf("the files named above differ here and on the server. Look at them, then run `mirabase drain %s --ack`: the next run merges", pathkey.ShellQuote(m.Dir)), nil
	}
	if run.code != exitOK || notSynced(run.stats, run.res) > 0 {
		return "the run did not end cleanly (see above)", nil
	}
	diff, err := c.Diff(ctx, m.Space, m.BranchID, "")
	if err != nil {
		return "", err
	}
	return diffNotToMerge(diff, filesHere(run.stats), run.maxDelete), nil
}

// filesHere are the files the directory has after a run.
func filesHere(st syncer.Stats) map[string]bool {
	here := map[string]bool{}
	for _, set := range []map[string]bool{st.Uploaded, st.Unchanged, st.Downloaded} {
		maps.Copy(here, set)
	}
	return here
}

// diffNotToMerge is notToMerge for what the branch changes. here are the files in the directory. The branch can
// delete more than this run did: an earlier one, without --merge, may have left deletions there.
func diffNotToMerge(diff []api.DiffEntry, here map[string]bool, maxDelete int) string {
	left, deleted := len(here), 0
	for _, d := range diff {
		switch {
		case d.Kind == "symlink" && d.Change == "modified":
			return fmt.Sprintf("%s is a symbolic link here and took the place of a file, and a merge leaves links out", pathkey.Display(d.Path))
		case d.Kind == "dir":
		case d.Change == "added":
			if here[d.Path] {
				left--
			}
		// Without a version of main it is a file that only the branch had.
		case d.Change == "deleted" && d.BaseVersionID != "":
			deleted++
		}
	}
	if !tooManyGone(deleted, left, maxDelete) {
		return ""
	}
	return fmt.Sprintf("it would delete %d files from main and leave %d of those that are there. If that is what you want, add --max-delete %d", deleted, left, deleted)
}

// explainMergeError prints what can be done about a merge the server refused.
func explainMergeError(err error, command string) {
	switch api.CodeOf(err) {
	case "merge_conflict":
		var e *api.Error
		var body struct {
			Error struct {
				Conflicts []struct {
					Path string `json:"path"`
				} `json:"conflicts"`
			} `json:"error"`
		}
		if errors.As(err, &e) && json.Unmarshal(e.Raw, &body) == nil {
			for _, x := range body.Error.Conflicts {
				fmt.Printf("  changed here and on main: %s\n", pathkey.Display(x.Path))
			}
		}
		fmt.Println("  to take one side for these files, add --on-conflict keep_main or --on-conflict keep_branch:")
	case "merge_too_large":
		fmt.Println("  merge it folder by folder, with --paths /folder:")
	default:
		fmt.Println("  to merge it later:")
	}
	fmt.Println("    " + command)
}

// mergeSummary says what a merge did.
func mergeSummary(r *api.MergeResult) string {
	written, deleted, folders := 0, 0, 0
	for _, x := range r.MergedItems {
		switch x.Op {
		case "delete":
			deleted++
		case "create", "update":
			written++
		case "mkdir":
			folders++
		}
	}
	line := "  nothing to merge into the main line"
	if len(r.MergedItems) > 0 {
		line = fmt.Sprintf("  merged into the main line: %d written, %d deleted", written, deleted)
	}
	if folders > 0 {
		line += fmt.Sprintf(", %d folders made", folders)
	}
	links := 0
	for _, x := range r.SkippedItems {
		if x.Reason == "symlink" {
			links++
		}
	}
	if links > 0 {
		line += fmt.Sprintf(", %d symbolic links left out", links)
	}
	return line
}
