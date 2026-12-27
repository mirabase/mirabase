package api

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"strings"
)

// ManagementKeyEnv holds a management key: it creates Spaces and sets who can use them, and reads and writes no
// content. It has its own variable, so that a shell can hold both keys and no command picks the wrong one.
const ManagementKeyEnv = "MIRABASE_MANAGEMENT_KEY"

const (
	managementTokenPrefix = "mb_manage_"
	// A key file is a few lines; anything longer is not one.
	maxKeyFileBytes = 16 << 10
)

// RefuseManagementKey stops a command that reads or writes content when MIRABASE_API_KEY holds a management key.
func RefuseManagementKey(key string) error {
	if strings.HasPrefix(key, managementTokenPrefix) {
		return errors.New("MIRABASE_API_KEY holds a management key, which cannot read or write content: set it to an access key (mb_live_...), and keep the management key in " + ManagementKeyEnv)
	}
	return nil
}

// ManagementClient builds the Client of the commands that manage Spaces and keys. The key comes from keyFile when it is
// given, otherwise from MIRABASE_MANAGEMENT_KEY; never from the command line, which other users of the machine can see.
func ManagementClient(keyFile string) (*Client, error) {
	key := strings.Trim(os.Getenv(ManagementKeyEnv), " \t\r\n")
	source := ManagementKeyEnv
	if keyFile != "" {
		var err error
		if key, err = readKeyFile(keyFile); err != nil {
			return nil, err
		}
		source = keyFile
	}
	if key == "" {
		return nil, errors.New(ManagementKeyEnv + " is not set: the account Owner creates a management key in the console under Agents; export it, or name a file that holds it with --key-file")
	}
	if strings.HasPrefix(key, keyTokenPrefix) {
		return nil, fmt.Errorf("%s holds an access key (mb_live_...); this command needs a management key (mb_manage_...), which the account Owner creates in the console under Agents", source)
	}
	base := EnvBaseURL()
	if base == "" {
		base = DefaultBaseURL
	}
	if err := checkBaseURL(base); err != nil {
		return nil, err
	}
	return New(base, key), nil
}

// readKeyFile reads the key from a file: the line MIRABASE_MANAGEMENT_KEY=<key>, or the key alone. A file other users
// can read is refused, as ssh refuses such a private key. Errors name the file, never its content.
func readKeyFile(name string) (string, error) {
	f, err := os.Open(name)
	if err != nil {
		return "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("%s is not a file", name)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return "", fmt.Errorf("other users can read %s: run chmod 600 on it first", name)
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxKeyFileBytes+1))
	if err != nil {
		return "", err
	}
	if len(raw) > maxKeyFileBytes {
		return "", fmt.Errorf("%s is too long to be a key file", name)
	}
	var bare []string
	for line := range strings.Lines(string(raw)) {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if value, ok := strings.CutPrefix(strings.TrimPrefix(line, "export "), ManagementKeyEnv+"="); ok {
			return strings.Trim(value, "\"'"), nil
		}
		if !strings.Contains(line, "=") {
			bare = append(bare, line)
		}
	}
	if len(bare) != 1 {
		return "", fmt.Errorf("%s does not hold a line %s=<key>", name, ManagementKeyEnv)
	}
	return bare[0], nil
}

// ListSpaces lists every Space the key administers.
func (c *Client) ListSpaces(ctx context.Context) ([]Space, error) {
	return listAll[Space](ctx, c, "/v2/spaces", nil)
}

// GetSpace reads one Space by id, ext:<external id> or default.
func (c *Client) GetSpace(ctx context.Context, space string) (*Space, error) {
	out := &Space{}
	return out, c.json(ctx, http.MethodGet, spacePath(space), nil, "", nil, out)
}

// CreateSpace makes a Space. idem makes a repeat return the same Space.
func (c *Client) CreateSpace(ctx context.Context, in CreateSpaceRequest, idem string) (*Space, error) {
	out := &Space{}
	return out, c.json(ctx, http.MethodPost, "/v2/spaces", nil, idem, in, out)
}

// RenameSpace gives a Space another name.
func (c *Client) RenameSpace(ctx context.Context, space, name string) (*Space, error) {
	out := &Space{}
	return out, c.json(ctx, http.MethodPatch, spacePath(space), nil, "", map[string]string{"name": name}, out)
}

// DeleteSpace deletes a Space and everything in it. confirmName repeats its name.
func (c *Client) DeleteSpace(ctx context.Context, space, confirmName string) (*SpaceDeletion, error) {
	out := &SpaceDeletion{}
	return out, c.json(ctx, http.MethodDelete, spacePath(space), url.Values{"confirm_name": {confirmName}}, "", nil, out)
}

func memberPath(space, principal string) string {
	return spacePath(space) + "/members/" + url.PathEscape(principal)
}

// ListMembers lists who can use a Space.
func (c *Client) ListMembers(ctx context.Context, space string) ([]SpaceMember, error) {
	return listAll[SpaceMember](ctx, c, spacePath(space)+"/members", nil)
}

// SetMember adds a member to a Space or changes its access.
func (c *Client) SetMember(ctx context.Context, space, principal string, in SetSpaceMemberRequest) (*SpaceMember, error) {
	out := &SpaceMember{}
	return out, c.json(ctx, http.MethodPut, memberPath(space, principal), nil, "", in, out)
}

// RemoveMember takes a member out of a Space.
func (c *Client) RemoveMember(ctx context.Context, space, principal string) error {
	return c.json(ctx, http.MethodDelete, memberPath(space, principal), nil, "", nil, nil)
}

// ListPrincipals lists the account's people and agents.
func (c *Client) ListPrincipals(ctx context.Context) ([]Principal, error) {
	return listAll[Principal](ctx, c, "/v2/principals", nil)
}

// CreatePrincipal makes an agent.
func (c *Client) CreatePrincipal(ctx context.Context, in CreatePrincipalRequest, idem string) (*Principal, error) {
	out := &Principal{}
	return out, c.json(ctx, http.MethodPost, "/v2/principals", nil, idem, in, out)
}

// RemovePrincipal removes an agent: its keys stop working and it leaves every Space.
func (c *Client) RemovePrincipal(ctx context.Context, principal string) error {
	return c.json(ctx, http.MethodDelete, "/v2/principals/"+url.PathEscape(principal), nil, "", nil, nil)
}

// ListKeys lists the account's access keys. It never returns a token.
func (c *Client) ListKeys(ctx context.Context) ([]APIKey, error) {
	return listAll[APIKey](ctx, c, "/v2/api-keys", nil)
}

// CreateKey issues an access key and returns its token, which the server shows once.
func (c *Client) CreateKey(ctx context.Context, in CreateAPIKeyRequest) (*APIKey, string, error) {
	var out struct {
		APIKey
		Token string `json:"token"`
	}
	if err := c.json(ctx, http.MethodPost, "/v2/api-keys", nil, "", in, &out); err != nil {
		return nil, "", err
	}
	return &out.APIKey, out.Token, nil
}

// NarrowKey takes access away from a key, or renames it.
func (c *Client) NarrowKey(ctx context.Context, key string, in NarrowAPIKeyRequest) (*APIKey, error) {
	out := &APIKey{}
	return out, c.json(ctx, http.MethodPatch, "/v2/api-keys/"+url.PathEscape(key), nil, "", in, out)
}

// RevokeKey stops a key from working.
func (c *Client) RevokeKey(ctx context.Context, key string) (*APIKey, error) {
	out := &APIKey{}
	return out, c.json(ctx, http.MethodDelete, "/v2/api-keys/"+url.PathEscape(key), nil, "", nil, out)
}
