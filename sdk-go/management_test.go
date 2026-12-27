package mirabase

import (
	"context"
	"encoding/json"
	"testing"
)

func TestManagementKeys(t *testing.T) {
	f := newFakeServer(t)
	f.route("POST", "/v2/management-keys", jsonReply(201, `{"id":"key_m","name":"team setup","agent_use":false,"token":"mb_manage_x"}`))
	f.route("GET", "/v2/management-keys", jsonReply(200, `{"data":[{"id":"key_m"}]}`))
	f.route("DELETE", "/v2/management-keys/key_m", jsonReply(200, `{"id":"key_m","revoked_issued_keys":2}`))
	c, _ := newTestClient(t, f)
	ctx := context.Background()
	key, err := c.ManagementKeys.Create(ctx, CreateManagementKeyParams{Name: "team setup"})
	if err != nil || key.Token != "mb_manage_x" || key.ID != "key_m" {
		t.Fatalf("create: %+v %v", key, err)
	}
	if f.to("POST", "/v2/management-keys")[0].Header.Get("Idempotency-Key") == "" {
		t.Fatal("Create sent no Idempotency-Key")
	}
	list, err := c.ManagementKeys.List(ctx)
	if err != nil || len(list.Data) != 1 {
		t.Fatalf("list: %+v %v", list, err)
	}
	if _, err := c.ManagementKeys.Revoke(ctx, "key_m", false); err != nil {
		t.Fatal(err)
	}
	revoked, err := c.ManagementKeys.Revoke(ctx, "key_m", true)
	if err != nil || revoked.RevokedIssuedKeys != 2 {
		t.Fatalf("revoke: %+v %v", revoked, err)
	}
	sent := f.to("DELETE", "/v2/management-keys/key_m")
	if len(sent[0].Query) != 0 || len(sent[1].Query["revoke_issued_keys"]) != 1 || sent[1].Query["revoke_issued_keys"][0] != "true" {
		t.Fatalf("queries %v, %v", sent[0].Query, sent[1].Query)
	}
}

func TestNarrowTransferAndRemove(t *testing.T) {
	f := newFakeServer(t)
	f.route("PATCH", "/v2/api-keys/key_1", jsonReply(200, `{"id":"key_1","capabilities":["knowledge:read"]}`))
	f.route("POST", "/v2/spaces/spc_1/transfer", jsonReply(200, `{"space_id":"spc_1","owner_id":"prn_2","previous_owner_id":"prn_1"}`))
	f.route("DELETE", "/v2/principals/prn_3", jsonReply(200, `{"id":"prn_3","removed":true,"keys_revoked":1,"memberships_removed":2,"owned_spaces":0}`))
	c, _ := newTestClient(t, f)
	ctx := context.Background()
	if _, err := c.Keys.Narrow(ctx, "key_1", NarrowKeyParams{Capabilities: &[]string{"knowledge:read"}}); err != nil {
		t.Fatal(err)
	}
	var body map[string]any
	if err := json.Unmarshal(f.to("PATCH", "/v2/api-keys/key_1")[0].Body, &body); err != nil || len(body) != 1 {
		t.Fatalf("narrow sent %v (%v), want grant_capabilities only", body, err)
	}
	moved, err := c.Spaces.Transfer(ctx, "spc_1", "prn_2")
	if err != nil || moved.OwnerID != "prn_2" {
		t.Fatalf("transfer: %+v %v", moved, err)
	}
	removed, err := c.Principals.Remove(ctx, "prn_3")
	if err != nil || !removed.Removed || removed.MembershipsRemoved != 2 {
		t.Fatalf("remove: %+v %v", removed, err)
	}
}
