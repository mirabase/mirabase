import { afterEach, beforeEach, expect, test } from "vitest";
import { FakeDeveloperServer } from "../../test-support/fake-developer-server.js";
import { type ExtractionSettings, type ExtractionType, Mirabase } from "./index.js";

const MEDICATION: ExtractionType = {
  name: "medication",
  description: "A medicine the user takes.",
  attributes: [
    { name: "dose_mg", type: "number" },
    { name: "frequency", type: "string", enum: ["daily", "weekly"], required: true },
  ],
};
const EXTRACTION: ExtractionSettings = { instructions: "Remember medicines and doses.", types: [MEDICATION] };
const SPACE = {
  id: "spc_1", name: "Health", is_default: false, access_role: "owner", extraction: EXTRACTION,
  created_at: "2026-12-10T08:00:00.000Z", updated_at: "2026-12-10T08:00:00.000Z",
};
const MEMORY = {
  id: "fact:ent_1:f1", entry_id: "ent_1", space_id: "spc_1", scope: "project", kind: "fact", status: "confirmed",
  text: "Takes 20 mg of atorvastatin daily.", pinned: false, custom_type: "medication",
  attributes: { dose_mg: 20, frequency: "daily" },
  created_at: "2026-12-10T08:00:00.000Z", updated_at: "2026-12-10T08:00:00.000Z",
};

let server: FakeDeveloperServer;

beforeEach(async () => {
  server = await new FakeDeveloperServer().start();
});

afterEach(async () => {
  await server.stop();
});

function client(): Mirabase {
  return new Mirabase({ apiKey: "mb_live_test", baseUrl: server.url, sleep: async () => {} });
}

test("spaces.update sends the extraction settings and the Space carries them back", async () => {
  server.route("PATCH", "/v2/spaces/spc_1", { json: SPACE });
  const space = await client().spaces.update("spc_1", { extraction: EXTRACTION });
  expect(space.extraction?.types?.[0]?.attributes?.[1]?.enum).toEqual(["daily", "weekly"]);
  expect(JSON.parse(server.to("PATCH", "/v2/spaces/spc_1")[0]?.body.toString("utf8") ?? "null")).toEqual({ extraction: EXTRACTION });
});

test("spaces.update clears one part or all of the settings with null", async () => {
  server.route("PATCH", "/v2/spaces/spc_1", { json: { ...SPACE, extraction: undefined } });
  const mb = client();
  await mb.spaces.update("spc_1", { extraction: { types: null } });
  await mb.spaces.update("spc_1", { extraction: null });
  const sent = server.to("PATCH", "/v2/spaces/spc_1").map((request) => JSON.parse(request.body.toString("utf8")) as unknown);
  expect(sent).toEqual([{ extraction: { types: null } }, { extraction: null }]);
});

test("a memory carries its custom type and attributes", async () => {
  server.route("GET", `/v2/memories/${encodeURIComponent(MEMORY.id)}`, { json: MEMORY });
  const memory = await client().memories.get(MEMORY.id);
  expect(memory.custom_type).toBe("medication");
  expect(memory.attributes).toEqual({ dose_mg: 20, frequency: "daily" });
});
