import { afterEach, beforeEach, expect, test } from "vitest";
import { FakeDeveloperServer } from "../../test-support/fake-developer-server.js";
import { Mirabase } from "./index.js";

let server: FakeDeveloperServer;
let mb: Mirabase;

beforeEach(async () => {
  server = await new FakeDeveloperServer().start();
  mb = new Mirabase({ apiKey: "mb_manage_test", baseUrl: server.url, sleep: async () => undefined });
});

afterEach(async () => {
  await server.stop();
});

function only(method: string, path: string) {
  const sent = server.to(method, path);
  expect(sent).toHaveLength(1);
  return sent[0]!;
}

const sentBody = (method: string, path: string): unknown => JSON.parse(only(method, path).body.toString("utf8"));

test("a management key is created, listed and revoked, and the keys it issued go only when asked", async () => {
  server
    .route("POST", "/v2/management-keys", { status: 201, json: { id: "key_m", token: "mb_manage_x" } })
    .route("GET", "/v2/management-keys", { json: { data: [{ id: "key_m" }] } })
    .route("DELETE", "/v2/management-keys/key_m", { json: { id: "key_m", revoked_issued_keys: 0 } });
  expect((await mb.managementKeys.create({ name: "team setup", agent_use: false })).token).toBe("mb_manage_x");
  expect(only("POST", "/v2/management-keys").headers["idempotency-key"]).toBeTruthy();
  expect((await mb.managementKeys.list()).data).toHaveLength(1);
  await mb.managementKeys.revoke("key_m");
  expect(only("DELETE", "/v2/management-keys/key_m").query.toString()).toBe("");
  await mb.managementKeys.revoke("key_m", { revokeIssuedKeys: true });
  expect(server.to("DELETE", "/v2/management-keys/key_m")[1]?.query.toString()).toBe("revoke_issued_keys=true");
});

test("narrow a key, transfer a Space, delete one with its name, remove an agent", async () => {
  server
    .route("PATCH", "/v2/api-keys/key_1", { json: { id: "key_1" } })
    .route("POST", "/v2/spaces/spc_1/transfer", { json: { space_id: "spc_1", owner_id: "prn_2" } })
    .route("DELETE", "/v2/spaces/spc_1", { json: { space_id: "spc_1", deleted: true, entries: 0 } })
    .route("DELETE", "/v2/principals/prn_1", { json: { id: "prn_1", removed: true } });
  await mb.keys.narrow("key_1", { grant_capabilities: ["knowledge:read"] });
  expect(sentBody("PATCH", "/v2/api-keys/key_1")).toEqual({ grant_capabilities: ["knowledge:read"] });
  await mb.spaces.transfer("spc_1", "prn_2");
  expect(sentBody("POST", "/v2/spaces/spc_1/transfer")).toEqual({ actor_id: "prn_2" });
  await mb.spaces.delete("spc_1", { confirmName: "Old plans" });
  expect(only("DELETE", "/v2/spaces/spc_1").query.get("confirm_name")).toBe("Old plans");
  expect((await mb.principals.remove("prn_1")).removed).toBe(true);
});
