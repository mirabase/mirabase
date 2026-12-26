package main

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"
)

const fixtureRootKey = "mbk_fixture_not_a_key_0123456789"

// selfHostCheckout writes what `scripts/self-host.sh up` leaves: .self-host/root-key.json with the given mode and
// client.env naming apiURL (left out when empty). It returns the checkout's root.
func selfHostCheckout(t *testing.T, mode os.FileMode, apiURL string) string {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, ".self-host")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(dir, "root-key.json")
	body := `{"tenant_id":"ten_1","api_key":{"id":"key_1","name":"admin"},"token":"` + fixtureRootKey + `"}` + "\n"
	if err := os.WriteFile(keyPath, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	// WriteFile's mode passes through the umask; the test wants this one exactly.
	if err := os.Chmod(keyPath, mode); err != nil {
		t.Fatal(err)
	}
	if apiURL != "" {
		env := "MIRABASE_API_URL=" + apiURL + "\nMIRABASE_API_KEY=" + fixtureRootKey + "\n"
		if err := os.WriteFile(filepath.Join(dir, "client.env"), []byte(env), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

// engineRecordingKeys answers every request and records the Authorization header it came with.
func engineRecordingKeys(t *testing.T) (*httptest.Server, *[]string) {
	t.Helper()
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Header.Get("Authorization"))
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{}`)
	}))
	t.Cleanup(srv.Close)
	return srv, &seen
}

func TestWebUsesTheSelfHostRootKeyWhenNoKeyIsSet(t *testing.T) {
	srv, seen := engineRecordingKeys(t)
	root := selfHostCheckout(t, 0o600, srv.URL)
	t.Setenv("MIRABASE_API_KEY", "")
	t.Setenv("MIRABASE_API_URL", "")

	// From the checkout itself and from a directory below it.
	nested := filepath.Join(root, "docs", "deep")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(root, ".self-host", "root-key.json")
	for _, dir := range []string{root, nested} {
		var out bytes.Buffer
		client, err := webClient(dir, &out)
		if err != nil {
			t.Fatalf("%s: %v", dir, err)
		}
		if !client.HasKey() || client.BaseURL != srv.URL {
			t.Fatalf("%s: key %v, address %q", dir, client.HasKey(), client.BaseURL)
		}
		if !strings.Contains(out.String(), keyPath) {
			t.Errorf("%s: the path of the key file is not printed: %q", dir, out.String())
		}
		if strings.Contains(out.String(), fixtureRootKey) {
			t.Errorf("%s: the key was printed: %q", dir, out.String())
		}
		if _, _, err := client.RawRequest(context.Background(), http.MethodGet, "/v2/whoami", nil, ""); err != nil {
			t.Fatal(err)
		}
	}
	if len(*seen) != 2 || (*seen)[0] != "Bearer "+fixtureRootKey || (*seen)[1] != "Bearer "+fixtureRootKey {
		t.Errorf("the engine saw %q", *seen)
	}
}

func TestWebPrefersTheEnvironmentOverTheSelfHostFile(t *testing.T) {
	srv, seen := engineRecordingKeys(t)
	// A file that would be refused is not even looked at when a key is set.
	root := selfHostCheckout(t, 0o644, "http://127.0.0.1:1")
	t.Setenv("MIRABASE_API_KEY", "key-from-the-shell")
	t.Setenv("MIRABASE_API_URL", srv.URL)
	var out bytes.Buffer
	client, err := webClient(root, &out)
	if err != nil {
		t.Fatal(err)
	}
	if out.Len() != 0 {
		t.Errorf("nothing to say when the key comes from the shell: %q", out.String())
	}
	if _, _, err := client.RawRequest(context.Background(), http.MethodGet, "/v2/whoami", nil, ""); err != nil {
		t.Fatal(err)
	}
	if len(*seen) != 1 || (*seen)[0] != "Bearer key-from-the-shell" {
		t.Errorf("the engine saw %q", *seen)
	}

	// MIRABASE_API_URL alone, with client.env: the file's key goes only to the file's address, and the shell's is
	// named as ignored.
	other := selfHostCheckout(t, 0o600, srv.URL)
	t.Setenv("MIRABASE_API_KEY", "")
	t.Setenv("MIRABASE_API_URL", "https://api.mirabase.io")
	out.Reset()
	client, err = webClient(other, &out)
	if err != nil {
		t.Fatal(err)
	}
	if client.BaseURL != srv.URL || !client.HasKey() {
		t.Errorf("address %q, key %v", client.BaseURL, client.HasKey())
	}
	if !strings.Contains(out.String(), "MIRABASE_API_URL is ignored") || strings.Contains(out.String(), fixtureRootKey) {
		t.Errorf("the shell's address is not named as ignored: %q", out.String())
	}

}

func TestWebUsesTheShellAddressForTheSelfHostKeyOnlyWhenItIsPrivate(t *testing.T) {
	srv, _ := engineRecordingKeys(t)
	t.Setenv("MIRABASE_API_KEY", "")
	// No client.env: the shell's address is used when it names this machine or a private network.
	root := selfHostCheckout(t, 0o600, "")
	for _, address := range []string{srv.URL, "http://localhost:8080", "http://10.0.0.5:8080", "http://192.168.1.20", "http://[::1]:8080"} {
		t.Setenv("MIRABASE_API_URL", address)
		var out bytes.Buffer
		client, err := webClient(root, &out)
		if err != nil {
			t.Fatalf("%s: %v", address, err)
		}
		if client.BaseURL != address || !client.HasKey() {
			t.Errorf("%s: address %q, key %v", address, client.BaseURL, client.HasKey())
		}
		if !strings.Contains(out.String(), "the server at MIRABASE_API_URL") {
			t.Errorf("%s: the source is not named: %q", address, out.String())
		}
	}
	for _, address := range []string{"https://api.mirabase.io", "http://8.8.8.8", "http://example.internal"} {
		t.Setenv("MIRABASE_API_URL", address)
		client, err := webClient(root, io.Discard)
		if err == nil || client != nil {
			t.Fatalf("%s: the root key would be sent there", address)
		}
		if strings.Contains(err.Error(), fixtureRootKey) {
			t.Errorf("%s: the key is in the message", address)
		}
	}
}

func TestWebRefusesASelfHostKeyOthersCanRead(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no group or other permission bits")
	}
	t.Setenv("MIRABASE_API_KEY", "")
	t.Setenv("MIRABASE_API_URL", "")
	for _, mode := range []os.FileMode{0o640, 0o604, 0o644, 0o660, 0o666} {
		root := selfHostCheckout(t, mode, "http://127.0.0.1:1")
		var out bytes.Buffer
		client, err := webClient(root, &out)
		if err == nil || client != nil {
			t.Fatalf("mode %04o was accepted", mode)
		}
		msg := err.Error() + out.String()
		if !strings.Contains(msg, "chmod 600") || !strings.Contains(msg, filepath.Join(root, ".self-host", "root-key.json")) {
			t.Errorf("mode %04o: the error does not name the file and the fix: %s", mode, msg)
		}
		if strings.Contains(msg, fixtureRootKey) {
			t.Errorf("mode %04o: the key is in the message", mode)
		}
	}
	// Narrower than 0600 is private too.
	root := selfHostCheckout(t, 0o400, "http://127.0.0.1:1")
	if _, err := webClient(root, io.Discard); err != nil {
		t.Errorf("mode 0400: %v", err)
	}
}

func TestWebNeverSendsTheSelfHostKeyToTheDefaultAddress(t *testing.T) {
	t.Setenv("MIRABASE_API_KEY", "")
	t.Setenv("MIRABASE_API_URL", "")
	// No client.env: the key has no address, and the default one is Mirabase Cloud.
	root := selfHostCheckout(t, 0o600, "")
	client, err := webClient(root, io.Discard)
	if err == nil || client != nil {
		t.Fatal("a root key without an address was accepted")
	}
	if !strings.Contains(err.Error(), "MIRABASE_API_URL") || strings.Contains(err.Error(), fixtureRootKey) {
		t.Errorf("unexpected message: %v", err)
	}
}

func TestWebSelfHostKeyFileProblemsNeverQuoteTheFile(t *testing.T) {
	t.Setenv("MIRABASE_API_KEY", "")
	t.Setenv("MIRABASE_API_URL", "")
	for name, body := range map[string]string{
		"not JSON":   "token " + fixtureRootKey + "\n",
		"no token":   `{"tenant_id":"ten_1","secret":"` + fixtureRootKey + `"}`,
		"empty file": "",
	} {
		root := selfHostCheckout(t, 0o600, "http://127.0.0.1:1")
		if err := os.WriteFile(filepath.Join(root, ".self-host", "root-key.json"), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := webClient(root, io.Discard)
		if err == nil {
			t.Fatalf("%s: accepted", name)
		}
		if strings.Contains(err.Error(), fixtureRootKey) {
			t.Errorf("%s: the message quotes the file: %v", name, err)
		}
	}
	// A line of noise before the JSON line, as a captured terminal can leave: read as scripts/self-host.sh reads it.
	root := selfHostCheckout(t, 0o600, "http://127.0.0.1:1")
	body := "Container mirabase-migrate-1 Started\n" + `{"token":"` + fixtureRootKey + `"}` + "\n"
	if err := os.WriteFile(filepath.Join(root, ".self-host", "root-key.json"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if client, err := webClient(root, io.Discard); err != nil || !client.HasKey() {
		t.Errorf("a JSON line after another line: %v", err)
	}
}

func TestWebWithoutASelfHostCheckoutStartsWithoutAKey(t *testing.T) {
	t.Setenv("MIRABASE_API_KEY", "")
	t.Setenv("MIRABASE_API_URL", "")
	var out bytes.Buffer
	client, err := webClient(t.TempDir(), &out)
	if err != nil {
		t.Fatal(err)
	}
	if client.HasKey() || out.Len() != 0 {
		t.Errorf("key %v, output %q", client.HasKey(), out.String())
	}
}

// The whole command, as `./scripts/self-host.sh console` and a user in the checkout start it: no variable, the key
// from the file, and nothing on the terminal that holds it.
func TestWebCommandInASelfHostCheckoutPrintsThePathAndNeverTheKey(t *testing.T) {
	srv, _ := engineRecordingKeys(t)
	root := selfHostCheckout(t, 0o600, srv.URL)
	t.Setenv("MIRABASE_API_KEY", "")
	t.Setenv("MIRABASE_API_URL", "")
	t.Chdir(root)

	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout := os.Stdout
	os.Stdout = write
	t.Cleanup(func() { os.Stdout = stdout })
	captured := make(chan string, 1)
	go func() {
		raw, _ := io.ReadAll(read)
		captured <- string(raw)
	}()

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- cmdWeb(ctx, []string{"--addr", "127.0.0.1:0"}) }()
	// The command prints its lines before it serves; give it a moment, then stop it as Ctrl-C does.
	time.Sleep(300 * time.Millisecond)
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("mirabase web did not stop")
	}
	os.Stdout = stdout
	write.Close()
	out := <-captured

	keyPath, _ := filepath.EvalSymlinks(filepath.Join(root, ".self-host", "root-key.json"))
	if !strings.Contains(out, keyPath) && !strings.Contains(out, filepath.Join(root, ".self-host", "root-key.json")) {
		t.Errorf("the path of the key file is not printed:\n%s", out)
	}
	if strings.Contains(out, fixtureRootKey) {
		t.Errorf("the key was printed:\n%s", out)
	}
	if strings.Contains(out, "MIRABASE_API_KEY is not set in this shell") {
		t.Errorf("the command started without the key:\n%s", out)
	}
	if !strings.Contains(out, "http://127.0.0.1:") {
		t.Errorf("no address to open:\n%s", out)
	}
	if !regexp.MustCompile(`(?m)^Mirabase (console|dashboard): http://127\.0\.0\.1:[0-9]+/open/[0-9a-f]{32} `).MatchString(out) {
		t.Errorf("the link that opens the page is not printed:\n%s", out)
	}
}
