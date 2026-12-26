package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
)

// The files `scripts/self-host.sh up` leaves in a self-hosted checkout: the tenant's root key as the bootstrap command
// printed it, and the address clients on this machine reach the deployment at.
const (
	selfHostDir       = ".self-host"
	selfHostKeyFile   = "root-key.json"
	selfHostClientEnv = "client.env"
)

// webClient builds the client `mirabase web` talks to the server with. A key in MIRABASE_API_KEY is used as it is.
// Without one, a self-hosted checkout around dir supplies its root key (selfHostKeyPath), so the console opens there
// with no variable to set. It prints the path of the file it used on out, never the key.
func webClient(dir string, out io.Writer) (*api.Client, error) {
	if strings.TrimSpace(os.Getenv("MIRABASE_API_KEY")) != "" {
		return api.NewOptionalFromEnv()
	}
	keyPath, found := selfHostKeyPath(dir)
	if !found {
		return api.NewOptionalFromEnv()
	}
	key, err := readSelfHostKey(keyPath)
	if err != nil {
		return nil, err
	}
	// The root key of a self-hosted deployment goes to that deployment and nowhere else: the address `up` wrote next to
	// the key. MIRABASE_API_URL in the shell may name another server (Mirabase Cloud, for one who uses both), so it is
	// used only when client.env has no address, and only when it names this machine or a private network.
	envPath := filepath.Join(filepath.Dir(keyPath), selfHostClientEnv)
	base := selfHostAPIURL(envPath)
	source := "the address in " + envPath
	shell := strings.TrimSpace(os.Getenv("MIRABASE_API_URL"))
	if base == "" {
		if shell == "" {
			return nil, fmt.Errorf("found the root key in %s, but no address for it: %s has no MIRABASE_API_URL. Run ./scripts/self-host.sh up again, or set MIRABASE_API_KEY and MIRABASE_API_URL", keyPath, envPath)
		}
		if !privateAddress(shell) {
			return nil, fmt.Errorf("found the root key in %s, but %s has no address for it, and MIRABASE_API_URL names a server outside this machine and its private network, so the root key is not sent there. Run ./scripts/self-host.sh up again, or set MIRABASE_API_KEY", keyPath, envPath)
		}
		base, source = shell, "the server at MIRABASE_API_URL"
	} else if shell != "" && !api.SameBaseURL(shell, base) {
		fmt.Fprintf(out, "MIRABASE_API_URL is ignored for the root key in %s: it goes only to the address in %s. Set MIRABASE_API_KEY to use another server.\n", keyPath, envPath)
	}
	if err := api.CheckBaseURL(base); err != nil {
		return nil, err
	}
	fmt.Fprintf(out, "MIRABASE_API_KEY is not set: using the root key in %s for %s.\n", keyPath, source)
	return api.New(base, key), nil
}

// privateAddress reports whether raw names this machine (localhost or a loopback address) or a private, link-local or
// unique-local address. A host name other than localhost is not resolved, so it does not count.
func privateAddress(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && (ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast())
}

// selfHostKeyPath finds .self-host/root-key.json in dir or the nearest directory above it.
func selfHostKeyPath(dir string) (string, bool) {
	if dir == "" {
		return "", false
	}
	dir = filepath.Clean(dir)
	for {
		candidate := filepath.Join(dir, selfHostDir, selfHostKeyFile)
		if _, err := os.Lstat(candidate); err == nil {
			return candidate, true
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", false
		}
		dir = parent
	}
}

// readSelfHostKey returns the token in a root key file. The file must be a regular file that only its owner can read
// (mode 0600 or narrower) and that the current user owns: a root key other users of the machine can read is refused, with the command that fixes it.
// No error repeats the file's content.
func readSelfHostKey(path string) (string, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return "", fmt.Errorf("the root key file %s cannot be read: %w", path, err)
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("the root key file %s is not a regular file, so it is not used; set MIRABASE_API_KEY instead", path)
	}
	// The walk up from the working directory can reach a directory other users can write to (/tmp, for one).
	if !ownedByCurrentUser(info) {
		return "", fmt.Errorf("the root key file %s belongs to another user of this machine, so it is not used; set MIRABASE_API_KEY instead", path)
	}
	// Windows reports no group or other permission bits; access there is governed by the folder's access control list.
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return "", fmt.Errorf("the root key file %s can be read by other users of this machine (mode %04o), so it is not used. Make it private with: chmod 600 %s", path, info.Mode().Perm(), pathkey.ShellQuote(path))
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("the root key file %s cannot be read: %w", path, err)
	}
	// The bootstrap command prints one JSON line; a file with other lines around it is read line by line, as
	// scripts/self-host.sh reads it. The decoder's message can quote the content, which is the key, so it is dropped.
	for _, text := range append([]string{string(raw)}, strings.Split(string(raw), "\n")...) {
		var doc struct {
			Token string `json:"token"`
		}
		if json.Unmarshal([]byte(text), &doc) == nil && strings.TrimSpace(doc.Token) != "" {
			return strings.TrimSpace(doc.Token), nil
		}
	}
	return "", errors.New("the root key file " + path + " holds no \"token\" as the bootstrap command prints it; set MIRABASE_API_KEY instead")
}

// selfHostAPIURL reads MIRABASE_API_URL from .self-host/client.env; empty when the file or the line is missing.
func selfHostAPIURL(path string) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	value := ""
	for _, line := range strings.Split(string(raw), "\n") {
		if rest, ok := strings.CutPrefix(strings.TrimSpace(line), "MIRABASE_API_URL="); ok {
			value = strings.Trim(strings.TrimSpace(rest), `"'`)
		}
	}
	return value
}
