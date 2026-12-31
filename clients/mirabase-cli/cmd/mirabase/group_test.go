package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
)

// groupServer keeps Spaces, agents, members and keys, as far as the group commands use them.
type groupServer struct {
	url        string
	spaces     []api.Space
	principals []api.Principal
	members    map[string][]api.SpaceMember
	keys       []api.APIKey
	writes     []string
	refuse     map[string]int // request prefix -> status
}

func newGroupServer(t *testing.T) *groupServer {
	t.Helper()
	s := &groupServer{members: map[string][]api.SpaceMember{}, refuse: map[string]int{}}
	server := httptest.NewServer(http.HandlerFunc(s.serve))
	t.Cleanup(server.Close)
	s.url = server.URL
	t.Setenv("MIRABASE_API_URL", server.URL)
	t.Setenv("MIRABASE_API_KEY", "")
	t.Setenv("MIRABASE_MANAGEMENT_KEY", testManagementKey)
	t.Setenv("MIRABASE_TEAM_HOME", filepath.Join(t.TempDir(), "team"))
	return s
}

func (s *groupServer) serve(w http.ResponseWriter, r *http.Request) {
	request := r.Method + " " + r.URL.Path
	w.Header().Set("Content-Type", "application/json")
	fail := func(status int) {
		w.WriteHeader(status)
		fmt.Fprintf(w, `{"error":{"status":%d,"code":"refused","message":"no","request_id":"req_1"}}`, status)
	}
	for prefix, status := range s.refuse {
		if strings.HasPrefix(request, prefix) {
			fail(status)
			return
		}
	}
	if r.Method != http.MethodGet {
		s.writes = append(s.writes, request)
	}
	reply := func(v any) { _ = json.NewEncoder(w).Encode(v) }
	list := func(v any) { reply(map[string]any{"data": v}) }
	path := strings.Split(strings.TrimPrefix(r.URL.Path, "/v2/"), "/")
	switch {
	case request == "GET /v2/spaces":
		list(s.spaces)
	case request == "GET /v2/principals":
		list(s.principals)
	case request == "GET /v2/api-keys":
		list(s.keys)
	case request == "POST /v2/spaces":
		var in api.CreateSpaceRequest
		_ = json.NewDecoder(r.Body).Decode(&in)
		s.spaces = append(s.spaces, api.Space{ID: fmt.Sprintf("col_%d", len(s.spaces)+1), Name: in.Name, ExternalID: in.ExternalID})
		reply(s.spaces[len(s.spaces)-1])
	case request == "POST /v2/principals":
		var in api.CreatePrincipalRequest
		_ = json.NewDecoder(r.Body).Decode(&in)
		s.principals = append(s.principals, api.Principal{ID: fmt.Sprintf("prn_%d", len(s.principals)+1), Kind: in.Kind, DisplayName: in.DisplayName, Capabilities: in.GrantCapabilities})
		reply(s.principals[len(s.principals)-1])
	case request == "POST /v2/api-keys":
		var in api.CreateAPIKeyRequest
		_ = json.NewDecoder(r.Body).Decode(&in)
		id := fmt.Sprintf("key_%d", len(s.keys)+1)
		s.keys = append(s.keys, api.APIKey{ID: id, PrincipalID: in.ActorID, Name: in.Name, Capabilities: in.GrantCapabilities, AllowedSpaceIds: in.AllowedSpaceIds, ExpiresAt: in.ExpiresAt})
		reply(map[string]any{"id": id, "expires_at": in.ExpiresAt, "token": "mb_live_token_of_" + id})
	case r.Method == http.MethodDelete && path[0] == "api-keys":
		s.revoke(func(k api.APIKey) bool { return k.ID == path[1] })
		reply(map[string]any{"id": path[1]})
	case r.Method == http.MethodDelete && path[0] == "principals":
		s.revoke(func(k api.APIKey) bool { return k.PrincipalID == path[1] })
		for space := range s.members {
			s.leave(space, path[1])
		}
		reply(map[string]any{"removed": true})
	case path[0] == "spaces" && len(path) == 2:
		for _, space := range s.spaces {
			if space.ID == path[1] || "ext:"+space.ExternalID == path[1] {
				reply(space)
				return
			}
		}
		fail(http.StatusNotFound)
	case path[0] == "spaces" && len(path) == 3:
		list(s.members[path[1]])
	case path[0] == "spaces" && r.Method == http.MethodPut:
		var in api.SetSpaceMemberRequest
		_ = json.NewDecoder(r.Body).Decode(&in)
		m := api.SpaceMember{PrincipalID: path[3], Role: in.Role, WriteMode: in.WriteMode}
		s.members[path[1]] = append(s.members[path[1]], m)
		reply(m)
	case path[0] == "spaces" && r.Method == http.MethodDelete:
		s.leave(path[1], path[3])
		reply(map[string]any{})
	default:
		fail(http.StatusNotFound)
	}
}

func (s *groupServer) revoke(which func(api.APIKey) bool) {
	for i := range s.keys {
		if which(s.keys[i]) {
			s.keys[i].RevokedAt = "2026-12-31T00:00:00Z"
		}
	}
}

func (s *groupServer) leave(space, principal string) {
	s.members[space] = slices.DeleteFunc(s.members[space], func(m api.SpaceMember) bool { return m.PrincipalID == principal })
}

func (s *groupServer) working() (ids []string) {
	for _, k := range s.keys {
		if k.RevokedAt == "" {
			ids = append(ids, k.ID)
		}
	}
	return ids
}

// group runs a group command and fails the test when it prints a key.
func group(t *testing.T, args ...string) (string, int, error) {
	t.Helper()
	var code int
	var err error
	printed := stdoutOf(t, func() { code, err = cmdGroup(context.Background(), args) })
	if all := printed + fmt.Sprint(err); strings.Contains(all, "mb_live_token") || strings.Contains(all, testMemberKey) || strings.Contains(all, testManagementKey) {
		t.Fatalf("group %v printed a key:\n%s", args, all)
	}
	return printed, exitCode(err, code), err
}

func mustGroup(t *testing.T, args ...string) string {
	t.Helper()
	printed, code, err := group(t, args...)
	if err != nil || code != 0 {
		t.Fatalf("group %v: code %d, %v\n%s", args, code, err, printed)
	}
	return printed
}

func keyFileOf(space, agent string) string {
	return filepath.Join(os.Getenv("MIRABASE_TEAM_HOME"), space, agent+".env")
}

func TestGroupCreateShowsThePlanThenMakesItOnce(t *testing.T) {
	s := newGroupServer(t)
	args := []string{"create", "web-team", "--agents", "planner:lead,coder,auditor:reader"}
	for extra, want := range map[string]int{"": 1, "--dry-run": 0} {
		printed, code, err := group(t, append(args, strings.Fields(extra)...)...)
		if !strings.Contains(printed, "ext:web-team: will be made") || !strings.Contains(printed, "planner") || code != want {
			t.Fatalf("code %d, %v, want %d and a plan:\n%s", code, err, want, printed)
		}
	}
	if len(s.writes) != 0 {
		t.Fatalf("a plan changed something: %v", s.writes)
	}

	mustGroup(t, append(args, "--yes")...)
	for i, want := range []struct {
		name, capabilities, role, write string
	}{
		{"planner", "[knowledge:read knowledge:write memory:confirm]", "editor", "direct"},
		{"coder", "[knowledge:read knowledge:write]", "editor", "proposal"},
		{"auditor", "[knowledge:read]", "viewer", ""},
	} {
		key, member := s.keys[i], s.members["col_1"][i]
		if fmt.Sprint(key.Capabilities) != want.capabilities || fmt.Sprint(key.AllowedSpaceIds) != "[col_1]" || key.ExpiresAt == "" || key.Name != "web-team/"+want.name {
			t.Errorf("%s has the key %+v", want.name, key)
		}
		if member.Role != want.role || member.WriteMode != want.write {
			t.Errorf("%s is the member %+v", want.name, member)
		}
		info, err := os.Stat(keyFileOf("col_1", want.name))
		if err != nil {
			t.Fatal(err)
		}
		if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
			t.Errorf("key file of %s has mode %v", want.name, info.Mode().Perm())
		}
	}
	if raw, _ := os.ReadFile(filepath.Join(filepath.Dir(keyFileOf("col_1", "coder")), ".gitignore")); string(raw) != "*\n" {
		t.Errorf("the key folder does not keep itself out of Git: %q", raw)
	}

	before := len(s.writes)
	if printed := mustGroup(t, append(args, "--yes")...); !strings.Contains(printed, "Nothing to do.") || len(s.writes) != before {
		t.Fatalf("a second run changed %v:\n%s", s.writes[before:], printed)
	}
	// One more agent, and the others stay as they are.
	mustGroup(t, "create", "web-team", "--agents", "planner,coder,auditor,tester:reader", "--yes")
	if len(s.keys) != 4 || len(s.working()) != 4 {
		t.Fatalf("keys after adding one agent: %v", s.working())
	}
}

func TestGroupKeyOnAnotherComputer(t *testing.T) {
	s := newGroupServer(t)
	mustGroup(t, "create", "web-team", "--agents", "coder", "--yes")
	t.Setenv("MIRABASE_TEAM_HOME", filepath.Join(t.TempDir(), "team"))
	before := len(s.writes)
	if _, code, err := group(t, "create", "web-team", "--agents", "coder,tester", "--yes"); code != 1 || !strings.Contains(err.Error(), "--new-key") {
		t.Fatalf("code %d, %v", code, err)
	}
	if len(s.writes) != before {
		t.Fatalf("a refused run changed %v", s.writes[before:])
	}
	mustGroup(t, "add", "web-team", "coder", "--new-key", "--yes")
	if got := s.working(); !slices.Equal(got, []string{"key_2"}) {
		t.Fatalf("working keys %v, want the new one only", got)
	}
	if k, err := readGroupKey(keyFileOf("col_1", "coder")); err != nil || k.keyID != "key_2" || k.space != "ext:web-team" {
		t.Fatalf("key file %+v, %v", k, err)
	}
	// An expired key is replaced without being asked for.
	s.keys[1].ExpiresAt = "2020-01-01T00:00:00Z"
	mustGroup(t, "add", "web-team", "coder", "--yes")
	if len(s.principals) != 1 || len(s.keys) != 3 {
		t.Fatalf("%d agents and %d keys, want the same agent with a third key", len(s.principals), len(s.keys))
	}
}

func TestGroupSetupThatFailsHalfWayGoesOnFromThere(t *testing.T) {
	s := newGroupServer(t)
	mustGroup(t, "create", "web-team", "--agents", "planner", "--yes")
	s.refuse["POST /v2/api-keys"] = http.StatusForbidden
	_, code, err := group(t, "add", "web-team", "coder", "--yes")
	if code != 1 || !strings.Contains(err.Error(), "ask the account's Owner") {
		t.Fatalf("code %d, %v", code, err)
	}
	if len(s.members["col_1"]) != 1 {
		t.Fatalf("the agent without a key was left in the Space: %v", s.members)
	}
	delete(s.refuse, "POST /v2/api-keys")
	mustGroup(t, "create", "web-team", "--agents", "planner,coder", "--yes")
	if got := s.working(); len(got) != 2 {
		t.Fatalf("working keys %v", got)
	}
}

func TestGroupRemoveAndRevokeKeepContentAndOthers(t *testing.T) {
	s := newGroupServer(t)
	mustGroup(t, "create", "web-team", "--agents", "planner,coder,tester", "--yes")
	mustGroup(t, "create", "docs", "--agents", "coder", "--yes")
	// A colleague's agent in the same Space, and a key for another place that an agent of the group has.
	s.principals = append(s.principals, api.Principal{ID: "prn_lin", Kind: "agent", DisplayName: "Lin"})
	s.members["col_1"] = append(s.members["col_1"], api.SpaceMember{PrincipalID: "prn_lin", Role: "editor"})
	s.keys = append(s.keys, api.APIKey{ID: "key_lin", PrincipalID: "prn_lin", Name: "Lin"},
		api.APIKey{ID: "key_other", PrincipalID: "prn_3", Name: "elsewhere", AllowedSpaceIds: []string{"col_2"}})

	if _, code, err := group(t, "remove", "web-team", "coder"); code != 1 || !strings.Contains(err.Error(), "--yes") || len(s.working()) != 6 {
		t.Fatalf("without --yes: code %d, %v, keys %v", code, err, s.working())
	}
	mustGroup(t, "remove", "web-team", "coder", "--yes")
	if _, err := os.Stat(keyFileOf("col_1", "coder")); !os.IsNotExist(err) {
		t.Fatalf("the key file is still there: %v", err)
	}
	printed := mustGroup(t, "revoke", "web-team", "--yes")
	if !strings.Contains(printed, "Lin (editor)") {
		t.Fatalf("who else can use the Space is not said:\n%s", printed)
	}
	if got := s.working(); !slices.Equal(got, []string{"key_4", "key_lin", "key_other"}) {
		t.Fatalf("working keys %v", got)
	}
	if got := s.members["col_1"]; len(got) != 1 || got[0].PrincipalID != "prn_lin" {
		t.Fatalf("members %v", got)
	}
	for _, w := range s.writes {
		if strings.HasPrefix(w, "DELETE /v2/spaces/col_1") && !strings.Contains(w, "/members/") {
			t.Fatalf("the Space was deleted: %s", w)
		}
	}
	// Nobody left to take out, and somebody can still use the Space: that is said, and it is no success.
	for _, args := range [][]string{{"revoke", "web-team"}, {"remove", "web-team", "coder"}} {
		if _, code, err := group(t, append(args, "--yes")...); code != 1 || !strings.Contains(err.Error(), "Lin (editor)") {
			t.Fatalf("%v: code %d, %v", args, code, err)
		}
	}
	s.members["col_1"] = []api.SpaceMember{{PrincipalID: "prn_me", Role: "owner"}}
	if printed := mustGroup(t, "revoke", "web-team", "--yes"); !strings.Contains(printed, "Nothing to do") {
		t.Fatalf("a second revoke:\n%s", printed)
	}
	if printed := mustGroup(t, "list"); strings.Contains(printed, "web-team") || !strings.Contains(printed, "docs") {
		t.Fatalf("list:\n%s", printed)
	}
}

// Whoever cuts off a leaked key must not be told that it is done while it works.
func TestGroupEndsAccessWhateverWasRenamed(t *testing.T) {
	for name, c := range map[string]struct {
		change func(s *groupServer)
		ref    string
	}{
		"the Space":            {func(s *groupServer) { s.spaces[0].ExternalID = "alpha2" }, "alpha2"},
		"the Space, by its id": {func(s *groupServer) { s.spaces[0].ExternalID = "alpha2" }, "col_1"},
		"the agent":            {func(s *groupServer) { s.principals[0].DisplayName = "Lead one" }, "alpha"},
		"the key":              {func(s *groupServer) { s.keys[0].Name = "old laptop" }, "alpha"},
		"all three": {func(s *groupServer) {
			s.spaces[0].ExternalID, s.principals[0].DisplayName, s.keys[0].Name = "alpha2", "Lead one", "old laptop"
		}, "alpha2"},
	} {
		for _, here := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s, key files here: %v", name, here), func(t *testing.T) {
				start := func() *groupServer {
					s := newGroupServer(t)
					mustGroup(t, "create", "alpha", "--agents", "lead1:lead,coder", "--yes")
					c.change(s)
					if !here {
						t.Setenv("MIRABASE_TEAM_HOME", filepath.Join(t.TempDir(), "team"))
					}
					return s
				}
				// Without a key file, a key that was renamed too cannot be told from one that somebody else made.
				unsure := !here && strings.Contains(start().keys[0].Name, "laptop")

				s := start()
				_, code, err := group(t, "remove", c.ref, "lead1", "--yes")
				if got := s.working(); unsure {
					if code != 1 || !strings.Contains(err.Error(), "no access was ended") || !strings.Contains(err.Error(), s.principals[0].DisplayName+" (editor)") {
						t.Errorf("remove: code %d, %v", code, err)
					}
				} else if code != 0 || !slices.Equal(got, []string{"key_2"}) {
					t.Errorf("remove: code %d, %v; working keys %v", code, err, got)
				}

				s = start()
				_, code, err = group(t, "revoke", c.ref, "--yes")
				if got := s.working(); unsure {
					if code != 1 || !strings.Contains(err.Error(), "still with access: "+s.principals[0].DisplayName) || !slices.Equal(got, []string{"key_1"}) {
						t.Errorf("revoke: code %d, %v; working keys %v", code, err, got)
					}
				} else if code != 0 || len(got) != 0 {
					t.Errorf("revoke: code %d, %v; working keys %v", code, err, got)
				}
			})
		}
	}
}

func TestGroupKnowsARenamedAgentAndSpace(t *testing.T) {
	s := newGroupServer(t)
	mustGroup(t, "create", "alpha", "--agents", "lead1:lead,coder", "--yes")
	// The new name of one is the old name of the other: the group's own names count.
	s.principals[0].DisplayName, s.principals[1].DisplayName = "coder", "Bob\x1b[2J"
	before := len(s.writes)
	if printed := mustGroup(t, "create", "alpha", "--agents", "lead1,coder", "--yes"); !strings.Contains(printed, "Nothing to do.") || len(s.writes) != before {
		t.Fatalf("a second run changed %v:\n%s", s.writes[before:], printed)
	}
	if printed := mustGroup(t, "list", "alpha"); !strings.Contains(printed, "lead1 (now named coder)") || strings.Contains(printed, "\x1b") {
		t.Fatalf("list:\n%q", printed)
	}
	if printed := mustGroup(t, "remove", "alpha", "coder", "--yes"); !slices.Equal(s.working(), []string{"key_1"}) || strings.Contains(printed, "\x1b") {
		t.Fatalf("working keys %v\n%q", s.working(), printed)
	}

	s.spaces[0].ExternalID = "alpha2"
	if printed := mustGroup(t, "list"); !strings.Contains(printed, "alpha2") || !strings.Contains(printed, "lead1") {
		t.Fatalf("list:\n%s", printed)
	}
	mustGroup(t, "create", "alpha2", "--agents", "lead1", "--yes")
	if k, err := readGroupKey(keyFileOf("col_1", "lead1")); err != nil || k.space != "ext:alpha2" || k.token != "mb_live_token_of_key_1" || len(s.working()) != 1 {
		t.Fatalf("key file %+v, %v; working keys %v", k, err, s.working())
	}
	mustGroup(t, "run", "alpha2", "lead1", "--", "true")
}

func TestGroupAfterItsSpaceWasDeleted(t *testing.T) {
	s := newGroupServer(t)
	mustGroup(t, "create", "four", "--agents", "a,b", "--yes")
	other := keyFileOf("col_1", "c")
	if err := writeGroupKey(groupKey{file: other, agent: "c", token: "x", url: s.url, space: "ext:four", keyID: "key_of_another_account", expires: "2030-01-01T00:00:00Z"}); err != nil {
		t.Fatal(err)
	}
	s.spaces[0] = api.Space{ID: "col_0", ExternalID: "gone"} // the server keeps the keys of a deleted Space
	mustGroup(t, "create", "four", "--agents", "a", "--yes")
	if got := s.working(); !slices.Equal(got, []string{"key_3"}) {
		t.Fatalf("working keys %v, want the new one only", got)
	}
	mustGroup(t, "run", "four", "a", "--", "true")
	if _, err := os.Stat(other); err != nil {
		t.Fatalf("a key file of another account was removed: %v", err)
	}

	// Deleted and not made again: revoke clears it, by name on this computer and on another one.
	for _, home := range []string{os.Getenv("MIRABASE_TEAM_HOME"), filepath.Join(t.TempDir(), "team")} {
		t.Setenv("MIRABASE_TEAM_HOME", home)
		s.keys[2].RevokedAt = ""
		s.spaces[1] = api.Space{ID: "col_00", ExternalID: "gone too"}
		mustGroup(t, "revoke", "four", "--yes")
		if got := s.working(); len(got) != 0 {
			t.Fatalf("working keys %v", got)
		}
		if _, err := os.Stat(keyFileOf("col_2", "a")); !os.IsNotExist(err) {
			t.Fatalf("the key file is still there: %v", err)
		}
	}
	if _, code, err := group(t, "revoke", "four", "--yes"); code != 1 || !strings.Contains(err.Error(), "no Space") {
		t.Fatalf("code %d, %v", code, err)
	}
}

func TestGroupRunWithOneNameForTwoSpaces(t *testing.T) {
	s := newGroupServer(t)
	mustGroup(t, "create", "alpha", "--agents", "a", "--yes")
	s.spaces[0].ExternalID = "beta"
	mustGroup(t, "create", "alpha", "--agents", "a", "--yes")
	if len(s.working()) != 2 {
		t.Fatalf("working keys %v: the renamed Space is still there", s.working())
	}
	if _, code, err := group(t, "run", "alpha", "a", "--", "true"); code != 1 || !strings.Contains(err.Error(), "col_1, col_2") || strings.Contains(err.Error(), "MIRABASE_API_URL") {
		t.Fatalf("code %d, %v", code, err)
	}
	// The name in the key file is out of date; the id is not.
	mustGroup(t, "run", "col_1", "a", "--", "sh", "-c", `[ "$MIRABASE_SPACE" = col_1 ]`)
}

func TestGroupKeyFolderOthersCanWrite(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no modes")
	}
	s := newGroupServer(t)
	s.spaces = []api.Space{{ID: "col_1", ExternalID: "web-team"}}
	dir := filepath.Dir(keyFileOf("col_1", "a"))
	if err := errors.Join(os.MkdirAll(dir, 0o700), os.Chmod(dir, 0o777)); err != nil {
		t.Fatal(err)
	}
	if _, code, err := group(t, "create", "web-team", "--agents", "a", "--yes"); code != 1 || !strings.Contains(err.Error(), "chmod 700") || len(s.working()) != 0 {
		t.Fatalf("code %d, %v, working keys %v", code, err, s.working())
	}
}

func TestGroupRevokeSaysWhoStillHasAccess(t *testing.T) {
	s := newGroupServer(t)
	mustGroup(t, "create", "web-team", "--agents", "planner,coder", "--yes")
	s.refuse["DELETE /v2/principals/prn_1"] = http.StatusInternalServerError
	_, code, err := group(t, "revoke", "web-team", "--yes")
	if code != 1 || !strings.Contains(err.Error(), "planner still has access") {
		t.Fatalf("code %d, %v", code, err)
	}
	if got := s.working(); !slices.Equal(got, []string{"key_1"}) {
		t.Fatalf("working keys %v: the other agent should be out", got)
	}
}

func TestGroupChangesNothingWhenItCannotStart(t *testing.T) {
	s := newGroupServer(t)
	mustGroup(t, "create", "web-team", "--agents", "coder", "--yes")
	s.spaces = append(s.spaces, api.Space{ID: "col_9", ExternalID: "mine", IsDefault: true})
	foreign := keyFileOf("col_1", "worker")
	if err := os.WriteFile(foreign, []byte("MIRABASE_API_KEY=of-mirabase-team\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	before := len(s.writes)
	for name, c := range map[string]struct {
		args string
		code int
	}{
		"another role":          {"create web-team --agents coder:lead", 1},
		"a foreign key file":    {"add web-team worker", 1},
		"a default Space":       {"create mine --agents a", 1},
		"add without the Space": {"add nope a", 1},
		"an unknown role":       {"create x --agents a:owner", 2},
		"an agent twice":        {"create x --agents a,a:lead", 2},
		"a path as a name":      {"create x --agents ../a", 2},
		"no agents":             {"create x", 2},
		"a host with one key":   {"create x --agents a --connect claude-desktop", 2},
		"an end in the past":    {"create x --agents a --expires 2020-01-01", 2},
		"the default Space":     {"create default --agents a", 2},
	} {
		if _, code, err := group(t, append(strings.Fields(c.args), "--yes")...); code != c.code || err == nil {
			t.Errorf("%s: code %d, %v; want %d", name, code, err, c.code)
		}
	}
	if len(s.writes) != before {
		t.Errorf("a refused command changed %v", s.writes[before:])
	}
	if raw, _ := os.ReadFile(foreign); string(raw) != "MIRABASE_API_KEY=of-mirabase-team\n" {
		t.Error("a key file of another tool was changed")
	}
	t.Setenv("MIRABASE_MANAGEMENT_KEY", testMemberKey)
	if _, _, err := group(t, "list"); err == nil || !strings.Contains(err.Error(), "needs a management key") {
		t.Errorf("an access key: %v", err)
	}
	t.Setenv("MIRABASE_MANAGEMENT_KEY", testManagementKey)
	s.refuse["GET /v2/spaces"] = http.StatusUnauthorized
	if _, _, err := group(t, "create", "x", "--agents", "a", "--yes"); err == nil || !strings.Contains(err.Error(), "The Owner creates a new one") {
		t.Errorf("a revoked management key: %v", err)
	}
}

func TestGroupConnectWritesNoKey(t *testing.T) {
	newGroupServer(t)
	home, project := t.TempDir(), t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("CODEX_HOME", "")
	t.Chdir(project)
	mustGroup(t, "create", "web-team", "--agents", "coder", "--connect", "codex,claude-code", "--yes")
	for _, file := range []string{filepath.Join(home, ".codex", "config.toml"), filepath.Join(project, ".mcp.json")} {
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(raw), "MIRABASE_API_KEY") || strings.Contains(string(raw), "mb_live_") {
			t.Errorf("%s:\n%s", file, raw)
		}
	}
}

// TestGroupRunChild is the command that the next test starts.
func TestGroupRunChild(t *testing.T) {
	out := os.Getenv("GROUP_RUN_CHILD")
	if out == "" {
		t.Skip("started by TestGroupRun")
	}
	var seen []string
	for _, name := range []string{"MIRABASE_API_KEY", "MIRABASE_AUTH", "MIRABASE_API_URL", "MIRABASE_SPACE", "MIRABASE_MANAGEMENT_KEY"} {
		seen = append(seen, os.Getenv(name))
	}
	if err := os.WriteFile(out, []byte(strings.Join(seen, " ")), 0o600); err != nil {
		t.Fatal(err)
	}
	os.Exit(7)
}

func TestGroupRun(t *testing.T) {
	s := newGroupServer(t)
	mustGroup(t, "create", "web-team", "--agents", "coder", "--yes")
	out := filepath.Join(t.TempDir(), "seen")
	t.Setenv("GROUP_RUN_CHILD", out)
	run := []string{"run", "web-team", "coder", "--", os.Args[0], "-test.run=^TestGroupRunChild$"}
	if _, code, err := group(t, run...); code != 7 || err != nil {
		t.Fatalf("code %d, %v; want the command's own 7", code, err)
	}
	raw, _ := os.ReadFile(out)
	if want := "mb_live_token_of_key_1 mb_live_token_of_key_1 " + s.url + " ext:web-team "; string(raw) != want {
		t.Fatalf("the command saw %q, want %q", raw, want)
	}
	file := keyFileOf("col_1", "coder")
	raw, _ = os.ReadFile(file)
	k, err := readGroupKey(file)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(strings.Replace(string(raw), k.expires, "2020-01-01T00:00:00Z", 1)), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, code, err := group(t, run...); code != 1 || !strings.Contains(err.Error(), "ended on 2020-01-01") {
		t.Fatalf("an expired key: code %d, %v", code, err)
	}
	for _, args := range [][]string{{"run", "web-team", "coder"}, {"run", "web-team", "coder", "ls"}} {
		if _, code, _ := group(t, args...); code != 2 {
			t.Errorf("%v exits with %d, want 2", args, code)
		}
	}
	if _, code, err := group(t, "run", "web-team", "tester", "--", "ls"); code != 1 || !strings.Contains(err.Error(), "no key of tester") {
		t.Errorf("an agent without a key here: code %d, %v", code, err)
	}
}
