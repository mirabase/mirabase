package main

import (
	"fmt"
	"maps"
	"path/filepath"
	"slices"
	"strings"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/ignore"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/syncer"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
)

// syncSummary is what `sync --once` prints after the drain report, on stdout: what reached the branch, and the command
// that merges the branch into the main line when something changed. Writes the drain reports as failed, and those that
// still wait, are left out of the counts. The paths themselves are not listed: a directory of thousands of files would bury the report.
func syncSummary(st syncer.Stats, res workspace.DrainResult, m *workspace.Meta) []string {
	lines, changed := syncCounts(st, res)
	if !changed {
		return append(lines, fmt.Sprintf("  the branch %s has no new changes from %s", m.Branch, m.Dir))
	}
	return append(lines,
		fmt.Sprintf("  the changes are on branch %s; the main line changes when you merge it:", m.Branch),
		"    "+mergeCommand(m, "Sync "+filepath.Base(m.Dir)),
	)
}

// mergeCommand is the command that merges the branch of m.
func mergeCommand(m *workspace.Meta, message string) string {
	return fmt.Sprintf("mirabase branch merge %s --message %s --space %s", pathkey.ShellQuote(m.Branch), pathkey.ShellQuote(message), pathkey.ShellQuote(m.Space))
}

// syncCounts returns the lines that say what the run did, and whether it changed the branch.
func syncCounts(st syncer.Stats, res workspace.DrainResult) ([]string, bool) {
	notThere := map[string]bool{}
	not := func(op journal.Op) {
		notThere[op.Path] = true
		if op.Kind == journal.OpRename && op.To != "" {
			notThere[op.To] = true
		}
	}
	for _, f := range res.Failed {
		not(f.Op)
	}
	for _, op := range res.Waiting {
		not(op)
	}
	count := func(set map[string]bool) int {
		n := 0
		for p := range set {
			if !notThere[p] {
				n++
			}
		}
		return n
	}
	uploaded, deleted := count(st.Uploaded), count(st.Deleted)
	parts := []string{
		fmt.Sprintf("%d uploaded", uploaded),
		fmt.Sprintf("%d unchanged (skipped)", len(st.Unchanged)),
		fmt.Sprintf("%d deleted", deleted),
		fmt.Sprintf("%d downloaded", len(st.Downloaded)),
	}
	if n := notSynced(st, res); n > 0 {
		parts = append(parts, fmt.Sprintf("%d not synced (see above)", n))
	}
	if len(res.Failed) > 0 {
		parts = append(parts, fmt.Sprintf("%d failed", len(res.Failed)))
	}
	return append([]string{"  summary: " + strings.Join(parts, ", ")}, leftOut(st.LeftOut)...), uploaded+deleted > 0
}

// maxLeftOut limits the paths leftOut names.
const maxLeftOut = 20

// leftOut names what the user's rules keep in the directory, so that a rule that does not do what was meant is seen.
func leftOut(paths map[string]bool) []string {
	if paths == nil {
		return nil
	}
	if len(paths) == 0 {
		return []string{fmt.Sprintf("  left out by %s: nothing", ignore.FileName)}
	}
	list := func(paths []string) string {
		slices.Sort(paths)
		more := ""
		if n := len(paths) - maxLeftOut; n > 0 {
			paths, more = paths[:maxLeftOut], fmt.Sprintf(" and %d more", n)
		}
		shown := make([]string, len(paths))
		for i, p := range paths {
			shown[i] = pathkey.Display(p)
		}
		return strings.Join(shown, ", ") + more
	}
	var there []string
	for p, onServer := range paths {
		if onServer {
			there = append(there, p)
		}
	}
	lines := []string{fmt.Sprintf("  left out by %s: %s", ignore.FileName, list(slices.Collect(maps.Keys(paths))))}
	if len(there) > 0 {
		lines = append(lines, "  still on the server from before, and no longer synced: "+list(there))
	}
	return lines
}

// notSynced counts the paths the drain report names as not synced.
func notSynced(st syncer.Stats, res workspace.DrainResult) int {
	n := len(res.NotSynced)
	for p := range st.Rejected {
		if !slices.ContainsFunc(res.NotSynced, func(x workspace.NotSynced) bool { return x.Path == p }) {
			n++
		}
	}
	return n
}
