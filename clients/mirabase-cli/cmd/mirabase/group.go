package main

import (
	"bufio"
	"cmp"
	"context"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/connect"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
)

const groupUsage = `Usage:
  mirabase group create <group> --agents name[:role],... [--expires 90d] [--connect host,...]
  mirabase group add <group> <agent>[:role] [--expires 90d] [--new-key]
  mirabase group list [<group>]
  mirabase group remove <group> <agent>
  mirabase group revoke <group>
  mirabase group run <group> <agent> -- <command>

A group is a set of agents that share one Space. Each agent has its own key, which opens that Space and no other, so
two groups cannot read each other. Roles:
  lead       writes directly, and confirms memories for the whole Space
  worker     writes new files; its changes to files of others wait for review (the role when none is named)
  reviewer   writes directly
  reader     only reads

create makes the Space ext:<group>, or uses it when it is there; add, remove and revoke change who is in the group.
These four show what they will do and ask first: --yes agrees beforehand, --dry-run only shows it. Running create or
add again changes nothing for an agent that is set up. remove and revoke end the keys at once and delete no content.
Keys are never printed. They are kept in ~/.config/mirabase/team/<Space id>/<agent>.env, which only you can read.
run starts a command as one agent of the group, with its key in the environment.
--connect also adds the MCP entry, without a key, to claude-code (.mcp.json in this directory), codex, cursor or
deepseek-harness.

All but run need a management key: MIRABASE_MANAGEMENT_KEY, or --key-file. Example:
  mirabase group create web-team --agents planner:lead,coder,auditor:reader --connect codex
  mirabase group run web-team coder -- codex`

// The roles of mirabase-team (mirabase/skills, bin/mirabase-team.mjs), with the same rights.
type groupRole struct {
	name, about  string
	capabilities []string
	access       api.SetSpaceMemberRequest
}

var groupRoles = []groupRole{
	{"lead", "writes directly and confirms memories", []string{"knowledge:read", "knowledge:write", "memory:confirm"}, memberAccess("editor", "direct", "")},
	{"worker", "writes; changes to files of others wait for review", []string{"knowledge:read", "knowledge:write"}, memberAccess("editor", "proposal", "")},
	{"reviewer", "writes directly", []string{"knowledge:read", "knowledge:write"}, memberAccess("editor", "direct", "")},
	{"reader", "only reads", []string{"knowledge:read"}, memberAccess("viewer", "", "")},
}

const defaultGroupRole = "worker"

// groupHosts are the hosts that read the key from the environment they are started in. The others keep one key in a
// file, or take it from the login shell, so every agent would be the same one there.
var groupHosts = []string{"claude-code", "codex", "cursor", "deepseek-harness"}

var (
	groupNamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
	// The names mirabase-team takes for a role: the key file is named after it.
	agentNamePattern = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,31}$`)
	spaceIDPattern   = regexp.MustCompile(`^col_[A-Za-z0-9]+$`)
)

// groupSpace is the Space a group name stands for: ext:<name>, or a Space named by its id.
func groupSpace(name string) (string, error) {
	if spaceIDPattern.MatchString(name) {
		return name, nil
	}
	short := strings.TrimPrefix(name, "ext:")
	if !groupNamePattern.MatchString(short) || short == "default" {
		return "", usageError{fmt.Errorf("a group is named with 1 to 64 lowercase letters, digits, dots, - and _, or by the id of its Space (col_...), not %q", cell(name))}
	}
	return "ext:" + short, nil
}

// groupKeyName is the name of an agent's key. It marks the agent as one of the group, on every computer, and stands in
// the history as the writer.
func groupKeyName(space *api.Space, agent string) string {
	return cmp.Or(space.ExternalID, space.ID) + "/" + agent
}

type groupAgent struct {
	// name is what the group calls the agent. It stays when the agent is renamed on the server.
	name      string
	principal api.Principal
	member    api.SpaceMember
	// live are the group's keys that still work; otherKeys counts working keys it has besides them.
	live      []api.APIKey
	otherKeys int
}

// label is the agent's name, with the one the server shows now when that is another.
func (a *groupAgent) label() string {
	if a.principal.DisplayName == a.name {
		return a.name
	}
	return fmt.Sprintf("%s (now named %s)", a.name, cell(a.principal.DisplayName))
}

func (a *groupAgent) role() string {
	switch {
	case a.member.Role != "editor":
		return "reader"
	case a.member.WriteMode == "proposal":
		return "worker"
	case slices.Contains(a.principal.Capabilities, "memory:confirm"):
		return "lead"
	}
	return "reviewer"
}

func (a *groupAgent) owns(keyID string) bool {
	return slices.ContainsFunc(a.live, func(k api.APIKey) bool { return k.ID == keyID })
}

// groupState is the group as the server has it.
type groupState struct {
	ref    string
	space  *api.Space
	agents []*groupAgent
	keys   []api.APIKey
	// owner and guests can use the Space and are not of the group. unsure are the guests with a key for this Space only,
	// as the group's agents have, that nothing shows to be the group's.
	owner, guests, unsure []string
}

func (g *groupState) agent(name string) *groupAgent {
	for _, a := range g.agents {
		if a.name == name {
			return a
		}
	}
	return nil
}

func (g *groupState) others() string {
	return cell(strings.Join(slices.Concat(g.owner, g.guests), ", "))
}

// agentOfKey is the name of the agent a key of the group in this Space was made for, "" for another key. Names on the
// server can change: the agent's, the key's and the Space's. What a key opens cannot be widened, so it opens this Space
// only; and either a key file on this computer has its id (local), or its name still ends as groupKeyName made it.
func agentOfKey(k api.APIKey, spaceID string, local map[string]string) string {
	if !slices.Equal(k.AllowedSpaceIds, []string{spaceID}) {
		return ""
	}
	if name := local[k.ID]; name != "" {
		return name
	}
	if at := strings.LastIndex(k.Name, "/"); at > 0 && agentNamePattern.MatchString(k.Name[at+1:]) {
		return k.Name[at+1:]
	}
	return ""
}

// localKeys are the keys of a Space that this computer has files of: key id -> agent.
func localKeys(home, spaceID string) map[string]string {
	out := map[string]string{}
	files, _ := filepath.Glob(filepath.Join(home, spaceID, "*.env"))
	for _, file := range files {
		// Also a file whose mode is too open: it says which key it is all the same.
		if k, _ := readGroupKey(file); k != nil && k.keyID != "" {
			out[k.keyID] = k.agent
		}
	}
	return out
}

func keyWorks(k api.APIKey, now time.Time) bool {
	if k.RevokedAt != "" {
		return false
	}
	end, err := time.Parse(time.RFC3339, k.ExpiresAt)
	return err != nil || end.After(now)
}

// loadGroup reads the group. Its space is nil when the Space does not exist.
func loadGroup(ctx context.Context, c *api.Client, ref, home string) (*groupState, error) {
	g := &groupState{ref: ref}
	space, err := c.GetSpace(ctx, ref)
	if err != nil && api.StatusOf(err) != http.StatusNotFound {
		return nil, groupRefused(err)
	}
	keys, failed := c.ListKeys(ctx)
	if failed != nil {
		return nil, groupRefused(failed)
	}
	g.keys = keys
	if err != nil {
		return g, nil
	}
	if space.IsDefault {
		return nil, fmt.Errorf("%s is somebody's default Space, with their own notes: a group needs a Space of its own", ref)
	}
	g.space = space
	members, err := c.ListMembers(ctx, space.ID)
	if err != nil {
		return nil, groupRefused(err)
	}
	principals, err := c.ListPrincipals(ctx)
	if err != nil {
		return nil, groupRefused(err)
	}
	now := time.Now()
	local := localKeys(home, space.ID)
	for _, m := range members {
		at := slices.IndexFunc(principals, func(p api.Principal) bool { return p.ID == m.PrincipalID })
		p := api.Principal{ID: m.PrincipalID}
		if at >= 0 {
			p = principals[at]
		}
		a := &groupAgent{principal: p, member: m}
		alike := false
		for _, k := range keys {
			if k.PrincipalID != p.ID {
				continue
			}
			name := agentOfKey(k, space.ID, local)
			// A key file here outweighs the name of another key.
			if name != "" && (a.name == "" || local[k.ID] != "") {
				a.name = name
			}
			switch {
			case !keyWorks(k, now):
			case name != "":
				a.live = append(a.live, k)
			default:
				a.otherKeys++
				alike = alike || slices.Equal(k.AllowedSpaceIds, []string{space.ID})
			}
		}
		if p.Kind == "agent" && !p.Removed && a.name != "" {
			g.agents = append(g.agents, a)
			continue
		}
		if m.Role == "owner" {
			g.owner = append(g.owner, "the Space's owner, "+cmp.Or(p.DisplayName, p.ID))
			continue
		}
		who := fmt.Sprintf("%s (%s)", cmp.Or(p.DisplayName, p.ID), m.Role)
		g.guests = append(g.guests, who)
		if alike {
			g.unsure = append(g.unsure, who)
		}
	}
	return g, nil
}

// groupRefused says what to do about a refusal of the management key.
func groupRefused(err error) error {
	switch api.StatusOf(err) {
	case http.StatusUnauthorized:
		return fmt.Errorf("the server did not accept the management key: it is mistyped, revoked or expired, belongs to another server, or its creator is no longer the account's Owner. The Owner creates a new one in the console under Agents: %w", err)
	case http.StatusForbidden:
		return fmt.Errorf("this management key may not do that. It sets up agents and Spaces of its own account only; ask the account's Owner: %w", err)
	}
	return err
}

// deadSpace is a deleted Space that had this group's name or id, with what is left of its group.
type deadSpace struct {
	id    string
	keys  []api.APIKey // still work, though they open nothing any more
	files []string
}

// deadSpaces finds them by the key files on this computer and by the names of the keys. Only keys of this account count.
func deadSpaces(ctx context.Context, c *api.Client, g *groupState, home string) ([]deadSpace, error) {
	files := map[string][]string{} // Space id -> key files
	ids := []string{}
	note := func(id string) {
		if !slices.Contains(ids, id) && (g.space == nil || g.space.ID != id) {
			ids = append(ids, id)
		}
	}
	all, _ := filepath.Glob(filepath.Join(home, "*", "*.env"))
	for _, file := range all {
		k, _ := readGroupKey(file)
		if k == nil || !k.isOf(g.ref) || !slices.ContainsFunc(g.keys, func(known api.APIKey) bool { return known.ID == k.keyID }) {
			continue
		}
		files[k.spaceID()] = append(files[k.spaceID()], file)
		note(k.spaceID())
	}
	now := time.Now()
	for _, k := range g.keys {
		if len(k.AllowedSpaceIds) != 1 || !keyWorks(k, now) {
			continue
		}
		id := k.AllowedSpaceIds[0]
		if agent := agentOfKey(k, id, nil); agent != "" && (id == g.ref || "ext:"+strings.TrimSuffix(k.Name, "/"+agent) == g.ref) {
			note(id)
		}
	}
	var out []deadSpace
	for _, id := range ids {
		if _, err := c.GetSpace(ctx, id); err == nil {
			continue
		} else if api.StatusOf(err) != http.StatusNotFound {
			return nil, groupRefused(err)
		}
		dead := deadSpace{id: id, files: files[id]}
		local := localKeys(home, id)
		for _, k := range g.keys {
			if keyWorks(k, now) && agentOfKey(k, id, local) != "" {
				dead.keys = append(dead.keys, k)
			}
		}
		if len(dead.keys)+len(dead.files) > 0 {
			out = append(out, dead)
		}
	}
	return out, nil
}

func describeDead(tio groupIO, dead []deadSpace) {
	for _, d := range dead {
		fmt.Fprintf(tio.out, "  Space %s was deleted: %d of its keys end, and %d key files on this computer are removed\n", cell(d.id), len(d.keys), len(d.files))
	}
}

func clearDead(ctx context.Context, c *api.Client, tio groupIO, dead []deadSpace) error {
	for _, d := range dead {
		for _, k := range d.keys {
			if _, err := c.RevokeKey(ctx, k.ID); err != nil {
				return fmt.Errorf("the key %s of the deleted Space %s was not ended: %w", cell(k.ID), cell(d.id), groupRefused(err))
			}
		}
		for _, file := range d.files {
			if err := os.Remove(file); err != nil {
				return err
			}
		}
		fmt.Fprintf(tio.out, "  Space %s: its keys and key files are gone\n", cell(d.id))
	}
	return nil
}

// groupKey is an agent's key file.
type groupKey struct {
	file, agent, token, url, space, keyID, expires string
}

func (k *groupKey) spaceID() string { return filepath.Base(filepath.Dir(k.file)) }

// isOf says whether the file is of the group: made by this command, for the Space with this name or id.
func (k *groupKey) isOf(ref string) bool {
	return k.keyID != "" && (k.space == ref || k.spaceID() == ref)
}

func teamHome() (string, error) {
	if dir := os.Getenv("MIRABASE_TEAM_HOME"); dir != "" {
		return filepath.Abs(dir)
	}
	home, err := os.UserHomeDir()
	return filepath.Join(home, ".config", "mirabase", "team"), err
}

// readGroupKey reads a key file; nil when there is none. The error names the file, never what it holds. A file that other
// users can read comes back with an error.
func readGroupKey(file string) (*groupKey, error) {
	info, err := os.Lstat(file)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > 16<<10 {
		return nil, fmt.Errorf("%s is not a key file", file)
	}
	raw, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	k := &groupKey{file: file, agent: strings.TrimSuffix(filepath.Base(file), ".env")}
	fields := map[string]*string{"MIRABASE_API_KEY": &k.token, "MIRABASE_API_URL": &k.url, "MIRABASE_SPACE": &k.space, "MIRABASE_KEY_ID": &k.keyID, "MIRABASE_KEY_EXPIRES": &k.expires}
	for line := range strings.Lines(string(raw)) {
		if name, value, ok := strings.Cut(strings.TrimSpace(line), "="); ok && fields[name] != nil {
			*fields[name] = value
		}
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return k, fmt.Errorf("other users can read %s: run chmod 600 on it first", file)
	}
	return k, nil
}

// writeGroupKey puts the key file in place in one step. The folder keeps itself out of Git, for a home directory that
// is a repository.
func writeGroupKey(k groupKey) error {
	dir := filepath.Dir(k.file)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if info, err := os.Stat(dir); err != nil {
		return err
	} else if runtime.GOOS != "windows" && info.Mode().Perm()&0o022 != 0 {
		return fmt.Errorf("other users can change files in %s: run chmod 700 on it first", dir)
	}
	if err := os.WriteFile(filepath.Join(dir, ".gitignore"), []byte("*\n"), 0o600); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, "."+k.agent+"-*.tmp") // mode 600
	if err != nil {
		return err
	}
	_, err = fmt.Fprintf(f, "# Key of the agent %s. Keep it on this computer.\nMIRABASE_API_KEY=%s\nMIRABASE_API_URL=%s\nMIRABASE_SPACE=%s\nMIRABASE_KEY_ID=%s\nMIRABASE_KEY_EXPIRES=%s\n",
		k.agent, k.token, k.url, k.space, k.keyID, k.expires)
	err = errors.Join(err, f.Sync(), f.Close())
	if err == nil {
		err = os.Rename(f.Name(), k.file)
	}
	if err != nil {
		os.Remove(f.Name())
	}
	return err
}

type wantedAgent struct {
	name string
	role string // "" when none was named
}

func parseAgents(list []string) ([]wantedAgent, error) {
	var out []wantedAgent
	for _, item := range list {
		name, role, named := strings.Cut(item, ":")
		if !agentNamePattern.MatchString(name) {
			return nil, usageError{fmt.Errorf("an agent is named with a lowercase letter, then up to 31 lowercase letters, digits, - and _, not %q", cell(name))}
		}
		if named && roleNamed(role) == nil {
			return nil, usageError{fmt.Errorf("unknown role %q: the roles are lead, worker, reviewer and reader", cell(role))}
		}
		if slices.ContainsFunc(out, func(w wantedAgent) bool { return w.name == name }) {
			return nil, usageError{fmt.Errorf("%s is named twice", name)}
		}
		out = append(out, wantedAgent{name, role})
	}
	return out, nil
}

func roleNamed(name string) *groupRole {
	if i := slices.IndexFunc(groupRoles, func(r groupRole) bool { return r.name == name }); i >= 0 {
		return &groupRoles[i]
	}
	return nil
}

// groupIO is what the group commands need from the terminal. Tests replace it.
type groupIO struct {
	connectIO
	yes, dry bool
}

// agree asks before a change. It is false when nothing is to be changed; with nobody to ask that is an error, so that a
// script without --yes does not go on as if it was done.
func (tio groupIO) agree(ctx context.Context) (bool, error) {
	switch {
	case tio.dry:
		return false, nil
	case tio.yes:
		return true, nil
	case !tio.terminal:
		return false, errors.New("nothing was changed, because there is no terminal to ask in. Run again with --yes to make these changes")
	}
	fmt.Fprint(tio.out, "\nMake these changes? [y/N] ")
	answer := make(chan string, 1)
	go func() {
		line, _ := bufio.NewReader(tio.in).ReadString('\n')
		answer <- strings.ToLower(strings.TrimSpace(line))
	}()
	select {
	case a := <-answer:
		if a == "y" || a == "yes" {
			return true, nil
		}
	case <-ctx.Done():
		fmt.Fprintln(tio.out)
	}
	fmt.Fprintln(tio.out, "Nothing was changed.")
	return false, nil
}

// groupSetup is what create and add were asked for.
type groupSetup struct {
	ref     string
	agents  []wantedAgent
	expires string
	create  bool // make the Space when it is not there
	newKey  bool
	hosts   []string
	tools   string
}

// groupStep is what is done for one agent.
type groupStep struct {
	name string
	role *groupRole
	have *groupAgent // nil: the agent is new
	key  bool        // a key is issued
	file *groupKey   // the key file is written again, for the Space's new name
	line string
}

// planAgents decides what each agent needs. Everything that is in the way is reported at once.
func planAgents(g *groupState, s groupSetup, dir func(*api.Space) string) ([]groupStep, error) {
	var steps []groupStep
	var problems []error
	for _, w := range s.agents {
		var local *groupKey
		var have *groupAgent
		if g.space != nil {
			var err error
			if local, err = readGroupKey(filepath.Join(dir(g.space), w.name+".env")); err != nil {
				problems = append(problems, err)
				continue
			}
			have = g.agent(w.name)
		}
		if local != nil && local.keyID == "" {
			problems = append(problems, fmt.Errorf("%s holds a key that this command did not make, perhaps mirabase-team: name the agent something else", local.file))
			continue
		}
		step := groupStep{name: w.name, have: have, role: roleNamed(cmp.Or(w.role, defaultGroupRole))}
		if have != nil {
			step.role = roleNamed(have.role())
			if w.role != "" && w.role != step.role.name {
				problems = append(problems, fmt.Errorf("%s is a %s in this group already. To make it a %s, remove it and add it again. It is a new agent then: files it wrote before count as files of others", w.name, step.role.name, w.role))
				continue
			}
		}
		here := local != nil && have != nil && have.owns(local.keyID)
		switch {
		case have == nil:
			step.key, step.line = true, "new agent with its own key"
		case s.newKey && len(have.live) > 0:
			step.key, step.line = true, "new key; the key it has now stops working"
		case len(have.live) == 0:
			step.key, step.line = true, "new key; it has none that works"
		case here && local.space != spaceAddress(g.space):
			local.space = spaceAddress(g.space)
			step.file, step.line = local, "already set up; its key file gets the Space's new name"
		case here:
			step.line = "already set up, nothing to do"
		default:
			problems = append(problems, fmt.Errorf("%s is in the group, and its key is not on this computer. Use it where it was set up, or replace that key: mirabase group add %s %s --new-key", w.name, strings.TrimPrefix(s.ref, "ext:"), w.name))
			continue
		}
		steps = append(steps, step)
	}
	return steps, errors.Join(problems...)
}

func setUpGroup(ctx context.Context, c *api.Client, e connect.Env, s groupSetup, tio groupIO) error {
	home, err := teamHome()
	if err != nil {
		return err
	}
	dir := func(space *api.Space) string { return filepath.Join(home, space.ID) }
	g, err := loadGroup(ctx, c, s.ref, home)
	if err != nil {
		return err
	}
	if g.space == nil && (!s.create || !strings.HasPrefix(s.ref, "ext:")) {
		return fmt.Errorf("there is no Space %s that this management key can use", s.ref)
	}
	steps, err := planAgents(g, s, dir)
	if err != nil {
		return err
	}
	connected, err := connectGroup(c, e, s, true)
	if err != nil {
		return err
	}
	dead, err := deadSpaces(ctx, c, g, home)
	if err != nil {
		return err
	}

	name := strings.TrimPrefix(s.ref, "ext:")
	fmt.Fprintf(tio.out, "Group %s on %s\n", name, c.BaseURL)
	if g.space == nil {
		fmt.Fprintf(tio.out, "  Space %s: will be made\n", s.ref)
	} else {
		fmt.Fprintf(tio.out, "  Space %s: exists (%s), used as it is\n", s.ref, cell(g.space.Name))
	}
	rows := [][]string{}
	pending := g.space == nil || len(dead) > 0
	for _, step := range steps {
		pending = pending || step.key || step.file != nil
		rows = append(rows, []string{"  " + step.name, step.role.name, step.role.about, step.line})
	}
	if err := table(tio.out, rows); err != nil {
		return err
	}
	if len(g.owner)+len(g.guests) > 0 {
		fmt.Fprintf(tio.out, "  Not of the group, and can use the Space too: %s\n", g.others())
	}
	describeDead(tio, dead)
	if slices.ContainsFunc(steps, func(step groupStep) bool { return step.key }) {
		place := filepath.Join(home, "<Space id>")
		if g.space != nil {
			place = dir(g.space)
		}
		fmt.Fprintf(tio.out, "  New keys open this Space only, end on %s, and are kept in %s\n", day(s.expires), place)
	}
	for _, step := range connected {
		describeStep(tio.out, step)
	}
	if !pending && !connect.Pending(connected) {
		fmt.Fprintln(tio.out, "Nothing to do.")
		return connectFailed(connected)
	}
	if ok, err := tio.agree(ctx); !ok {
		return err
	}

	fmt.Fprintln(tio.out, "\nDone:")
	if g.space == nil {
		if g.space, err = c.CreateSpace(ctx, api.CreateSpaceRequest{Name: name, ExternalID: name}, "mb-space-"+workspace.NewInstance()); err != nil {
			return groupRefused(err)
		}
		fmt.Fprintf(tio.out, "  Space %s made\n", s.ref)
	}
	if err := clearDead(ctx, c, tio, dead); err != nil {
		return err
	}
	for _, step := range steps {
		if step.file != nil {
			if err := writeGroupKey(*step.file); err != nil {
				return err
			}
			fmt.Fprintf(tio.out, "  %s: %s\n", step.name, step.file.file)
		}
		if !step.key {
			continue
		}
		file := filepath.Join(dir(g.space), step.name+".env")
		if err := issueGroupKey(ctx, c, g.space, step, s.expires, file); err != nil {
			return fmt.Errorf("%s: %w\nWhat is listed above is in place. Run the same command again to go on from there", step.name, groupRefused(err))
		}
		fmt.Fprintf(tio.out, "  %s: %s\n", step.name, file)
	}
	if connected, err = connectGroup(c, e, s, false); err != nil {
		return err
	}
	for _, step := range connected {
		describeStep(tio.out, step)
	}
	fmt.Fprintf(tio.out, "\nStart a command as one of them:\n  mirabase group run %s %s -- <command>\n", name, steps[0].name)
	return connectFailed(connected)
}

// issueGroupKey makes the agent when it is new, and its key. An older key is revoked once the new one is on disk.
func issueGroupKey(ctx context.Context, c *api.Client, space *api.Space, step groupStep, expires, file string) error {
	store := func(key *api.APIKey, token string) error {
		return writeGroupKey(groupKey{file: file, agent: step.name, token: token, url: c.BaseURL, space: spaceAddress(space), keyID: key.ID, expires: cmp.Or(key.ExpiresAt, expires)})
	}
	keyName := groupKeyName(space, step.name)
	if step.have == nil {
		_, _, err := makeAgent(ctx, c, agentSpec{
			name: step.name, keyName: keyName, expires: expires, capabilities: step.role.capabilities,
			spaces: []agentSpace{{space, step.role.access}}, onlySpaces: []string{space.ID},
		}, store)
		return err
	}
	key, token, err := c.CreateKey(ctx, api.CreateAPIKeyRequest{ActorID: step.have.principal.ID, Name: keyName, GrantCapabilities: step.role.capabilities, AllowedSpaceIds: []string{space.ID}, ExpiresAt: expires})
	if err != nil {
		return err
	}
	if token == "" {
		return errors.New("the server returned no key")
	}
	if err := store(key, token); err != nil {
		undo, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		defer cancel()
		if _, failed := c.RevokeKey(undo, key.ID); failed != nil {
			err = fmt.Errorf("%w; the key %s was made and could not be revoked: %v", err, key.ID, failed)
		}
		return err
	}
	for _, old := range step.have.live {
		if _, err := c.RevokeKey(ctx, old.ID); err != nil {
			return fmt.Errorf("the new key is in place, but the old one still works; run mirabase key revoke %s: %w", cell(old.ID), err)
		}
	}
	return nil
}

func connectGroup(c *api.Client, e connect.Env, s groupSetup, dry bool) ([]connect.Step, error) {
	var out []connect.Step
	for _, host := range s.hosts {
		// Claude Code's own command would keep one key for every agent, so it gets the project file, which names the variable.
		steps, err := connect.Connect(e, connect.Options{Host: host, APIURL: c.BaseURL, Tools: s.tools, Project: host == "claude-code", DryRun: dry})
		if err != nil {
			return nil, err
		}
		out = append(out, steps...)
	}
	return out, nil
}

func connectFailed(steps []connect.Step) error {
	for _, s := range steps {
		if s.Status == connect.Failed {
			return fmt.Errorf("%s: its configuration could not be read or written, as shown", connect.HostName(s.Host))
		}
	}
	return nil
}

// leaveGroup takes agents out of the group: one, or all of them. It succeeds only when it knows that their access ended.
func leaveGroup(ctx context.Context, c *api.Client, ref, only string, tio groupIO) error {
	home, err := teamHome()
	if err != nil {
		return err
	}
	g, err := loadGroup(ctx, c, ref, home)
	if err != nil {
		return err
	}
	var dead []deadSpace
	if only == "" {
		if dead, err = deadSpaces(ctx, c, g, home); err != nil {
			return err
		}
	}
	if g.space == nil && len(dead) == 0 {
		return fmt.Errorf("there is no Space %s that this management key can use", ref)
	}
	leaving := g.agents
	if only != "" {
		called := func(name func(*groupAgent) string) (out []*groupAgent) {
			for _, a := range g.agents {
				if name(a) == only {
					out = append(out, a)
				}
			}
			return out
		}
		if leaving = called(func(a *groupAgent) string { return a.name }); len(leaving) == 0 {
			leaving = called(func(a *groupAgent) string { return a.principal.DisplayName })
		}
	}
	if len(leaving)+len(dead) == 0 {
		return nobodyLeaves(g, only, tio)
	}
	fmt.Fprintf(tio.out, "Group %s on %s\n", strings.TrimPrefix(ref, "ext:"), c.BaseURL)
	for _, a := range leaving {
		note := "leaves; its key stops working at once"
		if a.otherKeys > 0 {
			note += "; it keeps the keys it has for other places"
		}
		fmt.Fprintf(tio.out, "  %s: %s\n", a.label(), note)
	}
	describeDead(tio, dead)
	if g.space != nil {
		fmt.Fprintf(tio.out, "  Space %s and everything in it stay\n", ref)
	}
	if only == "" && len(g.owner)+len(g.guests) > 0 {
		fmt.Fprintf(tio.out, "  Not of the group, and can still use the Space: %s\n", g.others())
		if len(g.guests) > 0 {
			fmt.Fprintf(tio.out, "  mirabase space access %s lists them and can end their access\n", ref)
		}
	}
	if ok, err := tio.agree(ctx); !ok {
		return err
	}
	fmt.Fprintln(tio.out, "\nDone:")
	var failed []error
	for _, a := range leaving {
		if err := removeFromGroup(ctx, c, g.space, a); err != nil {
			failed = append(failed, fmt.Errorf("%s still has access: %w", a.label(), groupRefused(err)))
			continue
		}
		fmt.Fprintf(tio.out, "  %s has no access any more\n", a.label())
		file := filepath.Join(home, g.space.ID, a.name+".env")
		local, err := readGroupKey(file)
		if local != nil && a.owns(local.keyID) {
			err = os.Remove(file)
		}
		if err != nil {
			fmt.Fprintf(tio.out, "    its key file, which no longer opens anything, is still there: %v\n", err)
		}
	}
	if err := clearDead(ctx, c, tio, dead); err != nil {
		failed = append(failed, err)
	}
	if only == "" && len(g.unsure) > 0 {
		failed = append(failed, fmt.Errorf("still with access: %s. Each has a key for this Space only, as the agents of a group have, and this command cannot tell whether it made it. If they are of the group, end their access: mirabase space access %s lists their ids", cell(strings.Join(g.unsure, ", ")), ref))
	}
	return errors.Join(failed...)
}

// nobodyLeaves is what remove and revoke say when they find nobody to take out. Somebody may be cutting off a leaked key:
// unless only the owner is left, that is a failure which names who still has access.
func nobodyLeaves(g *groupState, only string, tio groupIO) error {
	still := slices.Clone(g.guests)
	for _, a := range g.agents {
		if len(a.live)+a.otherKeys > 0 {
			still = append(still, a.label())
		}
	}
	what := "no agent is in the group"
	if only != "" {
		what = only + " is not in the group"
	}
	if len(still) == 0 {
		fmt.Fprintf(tio.out, "Nothing to do: %s, and only the Space's owner can use it.\n", what)
		return nil
	}
	return fmt.Errorf("%s, so no access was ended. These can still use the Space: %s. mirabase space access %s lists their ids and can end their access", what, cell(strings.Join(still, ", ")), g.ref)
}

func removeFromGroup(ctx context.Context, c *api.Client, space *api.Space, a *groupAgent) error {
	if a.otherKeys == 0 {
		return c.RemovePrincipal(ctx, a.principal.ID)
	}
	for _, k := range a.live {
		if _, err := c.RevokeKey(ctx, k.ID); err != nil {
			return err
		}
	}
	return c.RemoveMember(ctx, space.ID, a.principal.ID)
}

func listGroup(ctx context.Context, c *api.Client, ref string, tio groupIO) error {
	home, err := teamHome()
	if err != nil {
		return err
	}
	g, err := loadGroup(ctx, c, ref, home)
	if err != nil {
		return err
	}
	if g.space == nil {
		return fmt.Errorf("there is no Space %s that this management key can use", ref)
	}
	fmt.Fprintf(tio.out, "Space %s (%s)\n\n", ref, g.space.ID)
	rows := [][]string{{"AGENT", "ROLE", "KEY ENDS", "LAST USED", "KEY ON THIS COMPUTER"}}
	for _, a := range g.agents {
		ends, used, here := "no working key", "", "no"
		for _, k := range a.live {
			ends, used = day(k.ExpiresAt), max(used, k.LastUsedAt)
		}
		if local, err := readGroupKey(filepath.Join(home, g.space.ID, a.name+".env")); err == nil && local != nil && a.owns(local.keyID) {
			here = "yes"
		}
		rows = append(rows, []string{a.label(), a.role(), ends, day(used), here})
	}
	if err := table(tio.out, rows); err != nil {
		return err
	}
	if len(g.owner)+len(g.guests) > 0 {
		fmt.Fprintf(tio.out, "\nNot of the group, and can use the Space too: %s\n", g.others())
	}
	return nil
}

// listGroups finds the groups by the keys that work.
func listGroups(ctx context.Context, c *api.Client, tio groupIO) error {
	home, err := teamHome()
	if err != nil {
		return err
	}
	spaces, err := c.ListSpaces(ctx)
	if err != nil {
		return groupRefused(err)
	}
	keys, err := c.ListKeys(ctx)
	if err != nil {
		return groupRefused(err)
	}
	rows := [][]string{{"GROUP", "AGENTS"}}
	for i := range spaces {
		var agents []string
		local := localKeys(home, spaces[i].ID)
		for _, k := range keys {
			if agent := agentOfKey(k, spaces[i].ID, local); agent != "" && keyWorks(k, time.Now()) && !slices.Contains(agents, agent) {
				agents = append(agents, agent)
			}
		}
		if len(agents) > 0 {
			slices.Sort(agents)
			rows = append(rows, []string{cmp.Or(spaces[i].ExternalID, spaces[i].ID), strings.Join(agents, ", ")})
		}
	}
	if len(rows) == 1 {
		fmt.Fprintln(tio.out, "No group has an agent with a working key.")
		return nil
	}
	return table(tio.out, rows)
}

// runAsAgent starts a command with the key of one agent. It asks no server and needs no management key.
func runAsAgent(ref, agent string, command []string) (int, error) {
	home, err := teamHome()
	if err != nil {
		return 1, err
	}
	files, err := filepath.Glob(filepath.Join(home, "*", agent+".env"))
	if err != nil {
		return 1, err
	}
	var found []*groupKey
	for _, file := range files {
		k, err := readGroupKey(file)
		if k == nil && err == nil || k != nil && !k.isOf(ref) {
			continue
		}
		if err != nil {
			return 1, err
		}
		found = append(found, k)
	}
	if url := api.EnvBaseURL(); len(found) > 1 && url != "" {
		found = slices.DeleteFunc(found, func(k *groupKey) bool { return k.url != strings.TrimRight(url, "/") })
	}
	name := strings.TrimPrefix(ref, "ext:")
	switch len(found) {
	case 1:
	case 0:
		return 1, fmt.Errorf("this computer has no key of %s in the group %s: mirabase group list %s shows who is in it. If it is one of them, mirabase group add %s %s --new-key makes a key for this computer and ends the one it has", agent, name, name, name, agent)
	default:
		if !slices.ContainsFunc(found, func(k *groupKey) bool { return k.url != found[0].url }) {
			var ids []string
			for _, k := range found {
				ids = append(ids, k.spaceID())
			}
			return 1, fmt.Errorf("%s was the name of %d Spaces that this computer has keys for: %s. Name the one you mean by its id: mirabase group run <id> %s -- <command>. mirabase group revoke %s clears those that were deleted", name, len(ids), strings.Join(ids, ", "), agent, name)
		}
		return 1, fmt.Errorf("the group %s is on more than one server: set MIRABASE_API_URL to the one you mean", name)
	}
	k := found[0]
	if spaceIDPattern.MatchString(ref) {
		k.space = ref // the id holds when the Space got another name since
	}
	if end, err := time.Parse(time.RFC3339, k.expires); err == nil && !end.After(time.Now()) {
		return 1, fmt.Errorf("the key of %s ended on %s: mirabase group add %s %s makes a new one", agent, day(k.expires), name, agent)
	}
	cmd := exec.Command(command[0], command[1:]...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	// The agent must not find the key that manages every group.
	cmd.Env = slices.DeleteFunc(os.Environ(), func(v string) bool { return strings.HasPrefix(v, api.ManagementKeyEnv+"=") })
	cmd.Env = append(cmd.Env, "MIRABASE_API_KEY="+k.token, connect.CursorKeyEnv+"="+k.token, "MIRABASE_API_URL="+k.url, "MIRABASE_SPACE="+k.space)
	// Ctrl-C reaches the command from the terminal; a request to stop this process is passed on.
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM)
	defer signal.Stop(stop)
	if err := cmd.Start(); err != nil {
		return 1, err
	}
	ended := make(chan struct{})
	defer close(ended)
	go func() {
		select {
		case <-stop:
			_ = cmd.Process.Signal(syscall.SIGTERM)
		case <-ended:
		}
	}()
	err = cmd.Wait()
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return max(exit.ExitCode(), 1), nil
	}
	if err != nil {
		return 1, err
	}
	return 0, nil
}

func cmdGroup(ctx context.Context, args []string) (int, error) {
	if isHelp(args) {
		fmt.Println(groupUsage)
		return 0, nil
	}
	wrong := usageError{errors.New(groupUsage)}
	if len(args) == 0 {
		return 2, wrong
	}
	sub, rest := args[0], args[1:]
	if err := checkSubcommand("group", sub, groupUsage); err != nil {
		return 2, err
	}
	if sub == "run" {
		if isHelp(rest) {
			fmt.Println(groupUsage)
			return 0, nil
		}
		if len(rest) < 4 || rest[2] != "--" {
			return 2, wrong
		}
		ref, err := groupSpace(rest[0])
		if err != nil {
			return 2, err
		}
		if !agentNamePattern.MatchString(rest[1]) {
			return 2, wrong
		}
		return runAsAgent(ref, rest[1], rest[3:])
	}
	fs, keyFile := manageFlags("group "+sub, groupUsage)
	s := groupSetup{create: sub == "create"}
	tio := groupIO{connectIO: connectIO{out: os.Stdout, in: os.Stdin, terminal: isTerminal(os.Stdin) && isTerminal(os.Stdout)}}
	agents, hosts, expires := groupFlags(fs, sub, &s, &tio)
	pos := parseFlags(fs, rest)
	want := map[string]int{"create": 1, "add": 2, "remove": 2, "revoke": 1}[sub]
	if sub == "list" && len(pos) > 1 || sub != "list" && len(pos) != want {
		return 2, wrong
	}
	var err error
	if len(pos) > 0 {
		if s.ref, err = groupSpace(pos[0]); err != nil {
			return 2, err
		}
	}
	switch sub {
	case "create":
		if s.agents, err = parseAgents(splitList(*agents)); err == nil && len(s.agents) == 0 {
			err = usageError{errors.New("--agents names the agents of the group, such as --agents planner:lead,coder")}
		}
		for _, host := range splitList(*hosts) {
			if !slices.Contains(groupHosts, host) {
				return 2, usageError{fmt.Errorf("--connect takes %s, not %q: another host keeps one key for every agent, or none that this command can set", strings.Join(groupHosts, ", "), cell(host))}
			}
			s.hosts = append(s.hosts, host)
		}
	case "add", "remove":
		s.agents, err = parseAgents(pos[1:])
		if err == nil && sub == "remove" && s.agents[0].role != "" {
			err = wrong
		}
	}
	if err != nil {
		return 2, err
	}
	if s.expires, err = expiry(cmp.Or(*expires, "90d"), time.Now()); err != nil {
		return 2, err
	}
	c, err := api.ManagementClient(*keyFile)
	if err != nil {
		return 1, err
	}
	switch sub {
	case "create", "add":
		home, err := os.UserHomeDir()
		if err != nil {
			return 1, err
		}
		cwd, err := os.Getwd()
		if err != nil {
			return 1, err
		}
		return 0, setUpGroup(ctx, c, connect.Env{Home: home, GOOS: runtime.GOOS, Cwd: cwd, Getenv: os.Getenv}, s, tio)
	case "remove":
		return 0, leaveGroup(ctx, c, s.ref, s.agents[0].name, tio)
	case "revoke":
		return 0, leaveGroup(ctx, c, s.ref, "", tio)
	}
	if s.ref == "" {
		return 0, listGroups(ctx, c, tio)
	}
	return 0, listGroup(ctx, c, s.ref, tio)
}

// groupFlags gives each subcommand its own flags; the values of the others stay empty.
func groupFlags(fs *flag.FlagSet, sub string, s *groupSetup, tio *groupIO) (agents, hosts, expires *string) {
	agents, hosts, expires = new(string), new(string), new(string)
	if sub == "list" {
		return
	}
	fs.BoolVar(&tio.dry, "dry-run", false, "show what would be done and change nothing")
	fs.BoolVar(&tio.yes, "yes", false, "make the changes without asking")
	if sub == "create" || sub == "add" {
		expires = fs.String("expires", "90d", "when new keys end: a number of days (90d) or a date")
	}
	switch sub {
	case "create":
		agents = fs.String("agents", "", "the agents, separated by commas, each name or name:role")
		hosts = fs.String("connect", "", "also add the MCP entry to these hosts: "+strings.Join(groupHosts, ", "))
		fs.StringVar(&s.tools, "tools", "lean", "with --connect, lean: a short tool list for memory and files; full: every tool")
	case "add":
		fs.BoolVar(&s.newKey, "new-key", false, "replace the key of an agent that is in the group; the old one stops working")
	}
	return
}
