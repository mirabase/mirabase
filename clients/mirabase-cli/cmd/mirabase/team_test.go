package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	testManagementKey = "mb_manage_testtesttesttesttesttest"
	testMemberKey     = "mb_live_membermembermembermember"
)

// manageServer answers the management routes and records every request; fail names the ones it refuses.
type manageServer struct {
	mu   sync.Mutex
	seen []string
	body map[string]map[string]any
	fail map[string]bool
	auth map[string]bool
}

func newManageServer(t *testing.T, fail ...string) *manageServer {
	t.Helper()
	s := &manageServer{body: map[string]map[string]any{}, fail: map[string]bool{}, auth: map[string]bool{}}
	for _, f := range fail {
		s.fail[f] = true
	}
	server := httptest.NewServer(http.HandlerFunc(s.serve))
	t.Cleanup(server.Close)
	t.Setenv("MIRABASE_API_URL", server.URL)
	t.Setenv("MIRABASE_API_KEY", "")
	t.Setenv("MIRABASE_MANAGEMENT_KEY", testManagementKey)
	return s
}

func (s *manageServer) serve(w http.ResponseWriter, r *http.Request) {
	request := r.Method + " " + r.URL.Path
	raw, _ := io.ReadAll(r.Body)
	body := map[string]any{}
	_ = json.Unmarshal(raw, &body)
	s.mu.Lock()
	s.seen = append(s.seen, request)
	s.body[request] = body
	s.auth[r.Header.Get("Authorization")] = true
	refused := s.fail[request]
	s.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	if refused {
		w.WriteHeader(http.StatusForbidden)
		fmt.Fprint(w, `{"status":403,"code":"forbidden","message":"no","request_id":"req_1"}`)
		return
	}
	switch {
	case request == "GET /v2/spaces/ext:design":
		fmt.Fprint(w, `{"id":"spc_design","external_id":"design","name":"Design"}`)
	case request == "GET /v2/spaces/ext:product":
		fmt.Fprint(w, `{"id":"spc_product","external_id":"product","name":"Product"}`)
	case request == "GET /v2/spaces":
		fmt.Fprint(w, `{"data":[{"id":"spc_design","external_id":"design","name":"De\u001b[31msign","require_if_match_for_agents":true}]}`)
	case request == "POST /v2/spaces":
		fmt.Fprintf(w, `{"id":"spc_new","name":%q}`, body["name"])
	case request == "POST /v2/principals":
		fmt.Fprint(w, `{"id":"prn_lin","kind":"agent"}`)
	case request == "POST /v2/api-keys":
		fmt.Fprintf(w, `{"id":"key_lin","name":"Lin","token":%q}`, testMemberKey)
	case strings.HasPrefix(request, "PUT ") && strings.Contains(request, "/members/"):
		root, _ := body["write_root"].(string)
		fmt.Fprintf(w, `{"principal_id":"prn_lin","role":"editor","write_mode":"direct","write_root":%q}`, root)
	case request == "GET /v2/spaces/ext:design/members":
		fmt.Fprint(w, `{"data":[{"principal_id":"prn_dan","role":"editor","write_mode":"proposal"}]}`)
	case request == "DELETE /v2/principals/prn_lin":
		fmt.Fprint(w, `{"id":"prn_lin","removed":true}`)
	case request == "DELETE /v2/spaces/spc_old":
		fmt.Fprint(w, `{"space_id":"spc_old","deleted":true,"entries":3}`)
	case request == "PATCH /v2/api-keys/key_1":
		fmt.Fprint(w, `{"id":"key_1","name":"k","capabilities":["knowledge:read"],"allowed_space_ids":["spc_design"]}`)
	default:
		w.WriteHeader(http.StatusNotFound)
		fmt.Fprint(w, `{"status":404,"code":"not_found","message":"no such thing","request_id":"req_1"}`)
	}
}

func (s *manageServer) count(request string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, r := range s.seen {
		if r == request {
			n++
		}
	}
	return n
}

// stdoutOf runs f and returns what it printed.
func stdoutOf(t *testing.T, f func()) string {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	old := os.Stdout
	os.Stdout = w
	defer func() { os.Stdout = old }()
	f()
	w.Close()
	raw, _ := io.ReadAll(r)
	return string(raw)
}

func TestTeamAddWritesTheKeyFileAndNeverPrintsTheKey(t *testing.T) {
	s := newManageServer(t)
	out := filepath.Join(t.TempDir(), "lin.env")
	var err error
	printed := stdoutOf(t, func() {
		err = cmdTeam(context.Background(), []string{"add", "Lin", "--space", "ext:design,ext:product", "--out", out})
	})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(printed, "mb_live_") || strings.Contains(printed, "mb_manage_") {
		t.Fatalf("a key was printed:\n%s", printed)
	}
	raw, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	want := "MIRABASE_API_KEY=" + testMemberKey + "\nMIRABASE_API_URL=" + os.Getenv("MIRABASE_API_URL") + "\nMIRABASE_SPACE=ext:design\n"
	if string(raw) != want {
		t.Fatalf("key file:\n%s\nwant:\n%s", raw, want)
	}
	if info, _ := os.Stat(out); runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v, want 600", info.Mode().Perm())
	}
	for _, request := range []string{"PUT /v2/spaces/spc_design/members/prn_lin", "PUT /v2/spaces/spc_product/members/prn_lin"} {
		if s.count(request) != 1 {
			t.Errorf("%s sent %d times", request, s.count(request))
		}
	}
	// The key's reach is the membership, so that adding the agent to another Space later needs no new key.
	if _, set := s.body["POST /v2/api-keys"]["allowed_space_ids"]; set {
		t.Error("the member's key was limited to a list of Spaces")
	}
	for _, request := range []string{"POST /v2/api-keys", "POST /v2/principals"} {
		if strings.Contains(fmt.Sprint(s.body[request]["grant_capabilities"]), "knowledge:manage") {
			t.Errorf("%s asks for knowledge:manage", request)
		}
	}
	if len(s.auth) != 1 || !s.auth["Bearer "+testManagementKey] {
		t.Error("a request carried another credential than the management key")
	}
}

func TestFolderLimitsAMember(t *testing.T) {
	s := newManageServer(t)
	run := func(command func(context.Context, []string) error, args ...string) (string, error) {
		var err error
		printed := stdoutOf(t, func() { err = command(context.Background(), args) })
		return printed, err
	}
	// The folder is of the first Space only.
	if _, err := run(cmdTeam, "add", "Lin", "--space", "ext:design,ext:product", "--folder", "/copy", "--out", filepath.Join(t.TempDir(), "lin.env")); err != nil {
		t.Fatal(err)
	}
	if got := s.body["PUT /v2/spaces/spc_design/members/prn_lin"]["write_root"]; got != "/copy" {
		t.Fatalf("write_root of the first Space: %v", got)
	}
	if got, sent := s.body["PUT /v2/spaces/spc_product/members/prn_lin"]["write_root"]; sent {
		t.Fatalf("write_root of the second Space: %v", got)
	}
	// Somebody whose changes wait for review is not made a direct writer on the way.
	printed, err := run(cmdSpace, "access", "ext:design", "prn_dan", "editor", "--folder", "/copy")
	if err != nil {
		t.Fatal(err)
	}
	if _, sent := s.body["PUT /v2/spaces/ext:design/members/prn_dan"]["write_mode"]; sent {
		t.Fatal("the write mode of a member with proposals was sent")
	}
	if !strings.Contains(printed, "only in /copy") {
		t.Fatalf("printed %q", printed)
	}
	for _, args := range [][]string{
		{"access", "ext:design", "prn_dan", "viewer", "--folder", "/copy"},
		{"access", "ext:design", "prn_dan", "editor", "--folder", "copy"},
		{"access", "ext:design", "--folder", "/copy"},
	} {
		if _, err := run(cmdSpace, args...); err == nil {
			t.Fatalf("%v was accepted", args)
		}
	}
}

func TestTeamAddUndoesAHalfMadeMember(t *testing.T) {
	for _, failing := range []string{"PUT /v2/spaces/spc_product/members/prn_lin", "POST /v2/api-keys"} {
		s := newManageServer(t, failing)
		out := filepath.Join(t.TempDir(), "lin.env")
		if err := cmdTeam(context.Background(), []string{"add", "Lin", "--space", "ext:design,ext:product", "--out", out}); err == nil {
			t.Fatalf("%s failed and team add succeeded", failing)
		}
		if s.count("DELETE /v2/principals/prn_lin") != 1 {
			t.Errorf("after %s failed, the agent was left", failing)
		}
		if _, err := os.Stat(out); !os.IsNotExist(err) {
			t.Errorf("after %s failed, the key file was left", failing)
		}
	}
}

func TestTeamAddChangesNothingWhenItCannotStart(t *testing.T) {
	existing := filepath.Join(t.TempDir(), "taken.env")
	if err := os.WriteFile(existing, []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	for name, args := range map[string][]string{
		"the file exists":    {"add", "Lin", "--space", "ext:design", "--out", existing},
		"an unknown Space":   {"add", "Lin", "--space", "ext:design,ext:nope", "--out", filepath.Join(t.TempDir(), "a")},
		"no Space":           {"add", "Lin", "--out", filepath.Join(t.TempDir(), "a")},
		"no file":            {"add", "Lin", "--space", "ext:design"},
		"an unknown role":    {"add", "Lin", "--space", "ext:design", "--role", "owner", "--out", filepath.Join(t.TempDir(), "a")},
		"a control sequence": {"add", "Lin\x1b[2J", "--space", "ext:design", "--out", filepath.Join(t.TempDir(), "a")},
	} {
		s := newManageServer(t)
		if err := cmdTeam(context.Background(), args); err == nil {
			t.Errorf("%s: no error", name)
		}
		if s.count("POST /v2/principals") != 0 {
			t.Errorf("%s: an agent was made", name)
		}
	}
	if raw, _ := os.ReadFile(existing); string(raw) != "mine" {
		t.Error("an existing file was changed")
	}
}

func TestTeamAddOwnSpace(t *testing.T) {
	s := newManageServer(t)
	printed := stdoutOf(t, func() {
		if err := cmdTeam(context.Background(), []string{"add", "Lin", "--space", "ext:design", "--own-space", "--out", filepath.Join(t.TempDir(), "lin.env")}); err != nil {
			t.Fatal(err)
		}
	})
	if s.count("PUT /v2/spaces/spc_new/members/prn_lin") != 1 || !strings.Contains(printed, "You own this Space and can read it") {
		t.Fatalf("own Space not made or not explained:\n%s", printed)
	}
}

func TestEachKeyStaysInItsCommands(t *testing.T) {
	newManageServer(t)
	ctx := context.Background()
	// A content command refuses the management key before it sends anything.
	t.Setenv("MIRABASE_API_KEY", testManagementKey)
	err := cmdLs(ctx, []string{"--space", "s"})
	if err == nil || !strings.Contains(err.Error(), "MIRABASE_API_KEY holds a management key") || strings.Contains(err.Error(), testManagementKey) {
		t.Fatalf("ls with a management key: %v", err)
	}
	// And a management command refuses an access key, and does not fall back to MIRABASE_API_KEY.
	t.Setenv("MIRABASE_MANAGEMENT_KEY", testMemberKey)
	if err := cmdSpace(ctx, []string{"list"}); err == nil || !strings.Contains(err.Error(), "needs a management key") || strings.Contains(err.Error(), testMemberKey) {
		t.Fatalf("space list with an access key: %v", err)
	}
	t.Setenv("MIRABASE_MANAGEMENT_KEY", "")
	if err := cmdSpace(ctx, []string{"list"}); err == nil || !strings.Contains(err.Error(), "MIRABASE_MANAGEMENT_KEY is not set") {
		t.Fatalf("space list without a key: %v", err)
	}
}

func TestKeyFile(t *testing.T) {
	s := newManageServer(t)
	t.Setenv("MIRABASE_MANAGEMENT_KEY", "")
	ctx := context.Background()
	name := filepath.Join(t.TempDir(), "manage.env")
	list := func() error {
		var err error
		stdoutOf(t, func() { err = cmdSpace(ctx, []string{"list", "--key-file", name}) })
		return err
	}
	for _, content := range []string{"# the key\nMIRABASE_MANAGEMENT_KEY=" + testManagementKey + "\n", testManagementKey + "\n"} {
		if err := os.WriteFile(name, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := list(); err != nil {
			t.Fatal(err)
		}
	}
	if !s.auth["Bearer "+testManagementKey] {
		t.Fatal("the key of the file was not used")
	}
	if runtime.GOOS != "windows" {
		if err := os.Chmod(name, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := list(); err == nil || !strings.Contains(err.Error(), "chmod 600") {
			t.Fatalf("a file others can read: %v", err)
		}
	}
}

func TestSpaceAndKeyCommands(t *testing.T) {
	s := newManageServer(t)
	ctx := context.Background()
	printed := stdoutOf(t, func() {
		for _, args := range [][]string{{"list"}, {"create", "Design", "--id", "ext:design"}, {"delete", "spc_old", "--confirm-name", "Old"}} {
			if err := cmdSpace(ctx, args); err != nil {
				t.Errorf("space %v: %v", args, err)
			}
		}
		if err := cmdKey(ctx, []string{"narrow", "key_1", "--capabilities", "knowledge:read", "--spaces", "ext:design"}); err != nil {
			t.Error(err)
		}
	})
	if strings.Contains(printed, "\x1b") {
		t.Error("a control character of a Space name reached the terminal")
	}
	if got := s.body["POST /v2/spaces"]["external_id"]; got != "design" {
		t.Errorf("external_id = %v", got)
	}
	if got := fmt.Sprint(s.body["PATCH /v2/api-keys/key_1"]); got != "map[allowed_space_ids:[spc_design] grant_capabilities:[knowledge:read]]" {
		t.Errorf("narrow sent %s", got)
	}
	for _, args := range [][]string{nil, {"bogus"}, {"delete", "spc_old"}, {"access", "s", "p", "owner"}, {"access", "s", "p"}, {"rename", "s"}} {
		if code := exitCode(cmdSpace(ctx, args), 0); code != 2 {
			t.Errorf("space %v exits with %d, want 2", args, code)
		}
	}
	for _, args := range [][]string{nil, {"narrow", "key_1"}, {"revoke"}, {"narrow", "key_1", "--expires", "soon"}} {
		if code := exitCode(cmdKey(ctx, args), 0); code != 2 {
			t.Errorf("key %v exits with %d, want 2", args, code)
		}
	}
}

func TestExpiry(t *testing.T) {
	now := time.Date(2026, 12, 24, 10, 0, 0, 0, time.UTC)
	for in, want := range map[string]string{"": "", "30d": "2027-01-23T10:00:00Z", "2027-03-31": "2027-03-31T23:59:59Z"} {
		if got, err := expiry(in, now); err != nil || got != want {
			t.Errorf("expiry(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, in := range []string{"0d", "-1d", "2020-01-01", "tomorrow"} {
		if _, err := expiry(in, now); err == nil {
			t.Errorf("expiry(%q) was accepted", in)
		}
	}
}
