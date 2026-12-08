package api

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
)

// NewOptionalFromEnv builds a Client from MIRABASE_API_URL and MIRABASE_API_KEY without failing when MIRABASE_API_KEY
// is unset, so `mirabase web` can start and show the agent hosts before a key is configured.
func NewOptionalFromEnv() (*Client, error) {
	base := strings.TrimSpace(os.Getenv("MIRABASE_API_URL"))
	if base == "" {
		base = DefaultBaseURL
	}
	if err := checkBaseURL(base); err != nil {
		return nil, err
	}
	return New(base, strings.TrimSpace(os.Getenv("MIRABASE_API_KEY"))), nil
}

// CheckBaseURL reports why raw cannot be used as the API URL: the rule FromEnv applies to MIRABASE_API_URL.
func CheckBaseURL(raw string) error {
	return checkBaseURL(raw)
}

// SameBaseURL reports whether a and b name the same server: the same scheme, host and port (a default port written out
// equals one left out) and the same path, ignoring letter case in scheme and host and a trailing slash. An address
// that cannot be parsed equals nothing.
func SameBaseURL(a, b string) bool {
	na, okA := normalBaseURL(a)
	nb, okB := normalBaseURL(b)
	return okA && okB && na == nb
}

func normalBaseURL(raw string) (string, bool) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Hostname() == "" {
		return "", false
	}
	scheme := strings.ToLower(u.Scheme)
	port := u.Port()
	if port == "" {
		switch scheme {
		case "http":
			port = "80"
		case "https":
			port = "443"
		}
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	return scheme + "://" + host + ":" + port + strings.TrimRight(u.EscapedPath(), "/") + "?" + u.RawQuery, true
}

// HasKey reports whether the client holds an API key.
func (c *Client) HasKey() bool {
	return c != nil && c.key != ""
}

const (
	// keyTokenPrefix starts every key the service issues.
	keyTokenPrefix = "mb_live_"
	// keyPrefixLen is how much of a key may be shown: what the starter prints of a key it creates (its banner shows the
	// first 12 characters), which is less than the 16-character `prefix` the API lists for every key.
	keyPrefixLen = 12
	// keyShownMinLen: a key shorter than this shows nothing, so at least as much stays hidden as is shown.
	keyShownMinLen = 2 * keyPrefixLen
)

// KeyPrefix returns the first characters of the API key, enough to tell keys apart in a list: "mb_live_" and four more.
// It is empty for a key the service did not issue (a deployment's own secret can be any string, and a part of it
// could be most of it) and for one too short to show a part of.
func (c *Client) KeyPrefix() string {
	if c == nil || !strings.HasPrefix(c.key, keyTokenPrefix) || len(c.key) < keyShownMinLen {
		return ""
	}
	return c.key[:keyPrefixLen]
}

// KeyHint is KeyPrefix followed by "..." for display, "set" for a key that shows no prefix, and empty without a key.
func (c *Client) KeyHint() string {
	if !c.HasKey() {
		return ""
	}
	if p := c.KeyPrefix(); p != "" {
		return p + "..."
	}
	return "set"
}

// Forward sends one request to the server with the client's API key and returns the response as it came, whatever its
// status; the caller closes its body. pathAndQuery is appended to BaseURL unchanged, so the caller decides which paths
// may be reached. Only the headers in h are sent besides Authorization and User-Agent.
func (c *Client) Forward(ctx context.Context, method, pathAndQuery string, body io.Reader, size int64, h http.Header) (*http.Response, error) {
	if c == nil {
		return nil, errors.New("no API client is configured")
	}
	if !strings.HasPrefix(pathAndQuery, "/") {
		return nil, errors.New("the request path must start with /")
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(c.BaseURL, "/")+pathAndQuery, body)
	if err != nil {
		return nil, scrub(err)
	}
	for k, vs := range h {
		for _, v := range vs {
			req.Header.Add(k, v)
		}
	}
	req.Header.Set("User-Agent", "mirabase-cli/"+Version)
	if c.key != "" {
		req.Header.Set("Authorization", "Bearer "+c.key)
	}
	if body != nil {
		req.ContentLength = size
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, scrub(err)
	}
	return resp, nil
}

// rawResponseMax bounds what RawRequest reads of a response.
const rawResponseMax = 4 << 20

// RawRequest sends a small JSON request with Forward and returns the status and the whole body. A body larger than
// 4 MiB is an error, never a silently shortened result.
func (c *Client) RawRequest(ctx context.Context, method, pathAndQuery string, body []byte, contentType string) (int, []byte, error) {
	h := http.Header{}
	if contentType != "" {
		h.Set("Content-Type", contentType)
	}
	var rdr io.Reader
	if len(body) > 0 {
		rdr = bytes.NewReader(body)
	}
	resp, err := c.Forward(ctx, method, pathAndQuery, rdr, int64(len(body)), h)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	out, err := io.ReadAll(io.LimitReader(resp.Body, rawResponseMax+1))
	if err != nil {
		return resp.StatusCode, nil, scrub(err)
	}
	if len(out) > rawResponseMax {
		return resp.StatusCode, nil, errors.New("the response is larger than 4 MiB")
	}
	return resp.StatusCode, out, nil
}
