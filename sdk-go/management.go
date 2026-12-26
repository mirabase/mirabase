package mirabase

import (
	"context"
	"net/url"
	"time"
)

// ManagementKey creates Spaces and sets who can use them; it cannot read or write content.
type ManagementKey struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Prefix string `json:"prefix"`
	// AgentUse is true when the key is made for an AI agent: it works over MCP, and it cannot delete a Space, over MCP
	// or the REST API.
	AgentUse   bool       `json:"agent_use"`
	CreatedBy  string     `json:"created_by"`
	CreatedAt  time.Time  `json:"created_at"`
	ExpiresAt  *time.Time `json:"expires_at,omitempty"`
	RevokedAt  *time.Time `json:"revoked_at,omitempty"`
	LastUsedAt *time.Time `json:"last_used_at,omitempty"`
	// IssuedKeys counts the live keys it issued.
	IssuedKeys int `json:"issued_keys"`
}

// IssuedManagementKey is a new management key. Token appears once and cannot be shown again; it is empty when the
// request was a repeat of one that already succeeded.
type IssuedManagementKey struct {
	ManagementKey
	Token string `json:"token,omitempty"`

	Meta ResponseMeta `json:"-"`
}

// ManagementKeyList is the account's management keys, live ones first.
type ManagementKeyList struct {
	Data []ManagementKey `json:"data"`

	Meta ResponseMeta `json:"-"`
}

// RevokedManagementKey is a revoked management key and how many keys it had issued were revoked with it.
type RevokedManagementKey struct {
	ManagementKey
	RevokedIssuedKeys int `json:"revoked_issued_keys"`

	Meta ResponseMeta `json:"-"`
}

// CreateManagementKeyParams are the fields of a new management key. AgentUse makes it for an AI agent: it works over
// MCP, cannot delete a Space, over MCP or the REST API, and needs ExpiresAt.
type CreateManagementKeyParams struct {
	Name      string     `json:"name"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	AgentUse  bool       `json:"agent_use,omitempty"`
}

// NarrowKeyParams are the access left to a key. Nil fields stay as they are; more access than the key has is refused.
type NarrowKeyParams struct {
	Name          string     `json:"name,omitempty"`
	Capabilities  *[]string  `json:"grant_capabilities,omitempty"`
	AllowedSpaces *[]string  `json:"allowed_space_ids,omitempty"`
	ExpiresAt     *time.Time `json:"expires_at,omitempty"`
}

// SpaceTransfer says who owns a Space after a transfer.
type SpaceTransfer struct {
	SpaceID         string `json:"space_id"`
	OwnerID         string `json:"owner_id"`
	PreviousOwnerID string `json:"previous_owner_id,omitempty"`

	Meta ResponseMeta `json:"-"`
}

// RemovedPrincipal is what removing an Agent took away. OwnedSpaces counts the Spaces it still owns.
type RemovedPrincipal struct {
	ID                 string `json:"id"`
	Removed            bool   `json:"removed"`
	KeysRevoked        int    `json:"keys_revoked"`
	MembershipsRemoved int    `json:"memberships_removed"`
	OwnedSpaces        int    `json:"owned_spaces"`

	Meta ResponseMeta `json:"-"`
}

// ManagementKeysService manages management keys. Reach it as Client.ManagementKeys. Only the account Owner, signed in as
// a person, can create one.
type ManagementKeysService struct{ c *Client }

// List lists the account's management keys, live ones first. It never returns a token.
func (s *ManagementKeysService) List(ctx context.Context, opts ...RequestOption) (*ManagementKeyList, error) {
	out := &ManagementKeyList{}
	meta, err := s.c.t.call(ctx, &request{op: opManagementKeysList}, nil, out, opts)
	if err != nil {
		return nil, err
	}
	out.Meta = meta
	return out, nil
}

// Create makes a management key and returns its token, once.
func (s *ManagementKeysService) Create(ctx context.Context, params CreateManagementKeyParams, opts ...RequestOption) (*IssuedManagementKey, error) {
	out := &IssuedManagementKey{}
	meta, err := s.c.t.call(ctx, &request{op: opManagementKeysCreate}, params, out, opts)
	if err != nil {
		return nil, err
	}
	out.Meta = meta
	return out, nil
}

// Revoke revokes a management key. The keys it issued keep working unless revokeIssuedKeys is true. Repeating it is safe.
func (s *ManagementKeysService) Revoke(ctx context.Context, keyID string, revokeIssuedKeys bool, opts ...RequestOption) (*RevokedManagementKey, error) {
	r := &request{op: opManagementKeysRevoke, pathParams: map[string]string{"key_id": keyID}, repeatable: true}
	if revokeIssuedKeys {
		r.query = url.Values{"revoke_issued_keys": {"true"}}
	}
	out := &RevokedManagementKey{}
	meta, err := s.c.t.call(ctx, r, nil, out, opts)
	if err != nil {
		return nil, err
	}
	out.Meta = meta
	return out, nil
}

// Narrow takes access away from a live key without replacing its token, or renames it.
func (s *KeysService) Narrow(ctx context.Context, keyID string, params NarrowKeyParams, opts ...RequestOption) (*APIKey, error) {
	out := &APIKey{}
	meta, err := s.c.t.call(ctx, &request{op: opKeysNarrow, pathParams: map[string]string{"key_id": keyID}}, params, out, opts)
	if err != nil {
		return nil, err
	}
	out.Meta = meta
	return out, nil
}

// PrincipalsService removes Agents. Reach it as Client.Principals.
type PrincipalsService struct{ c *Client }

// Remove revokes an Agent's keys and takes it out of every Space. What it wrote stays. A person is refused.
func (s *PrincipalsService) Remove(ctx context.Context, principalID string, opts ...RequestOption) (*RemovedPrincipal, error) {
	out := &RemovedPrincipal{}
	meta, err := s.c.t.call(ctx, &request{op: opPrincipalsRemove, pathParams: map[string]string{"principal_id": principalID}}, nil, out, opts)
	if err != nil {
		return nil, err
	}
	out.Meta = meta
	return out, nil
}
