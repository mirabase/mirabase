/**
 * The stand-in of `testing/memory-service.ts` behaves as the engine does, and shows the faults it is there to show: each
 * case below runs a client that gets it wrong next to one that gets it right, and only the second leaves the right
 * Entries. Without this, a test of a plugin could pass because the stand-in is too kind.
 *
 * The answers are also checked against a real engine when `MIRABASE_LIVE_API_URL` and `MIRABASE_LIVE_API_KEY` name one
 * on this machine; use an engine you throw away.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { json } from "../../../testing/fake.js";
import { MemoryService } from "../../../testing/memory-service.js";

type Message = { role: "user" | "assistant"; content: string };
const say = (...texts: string[]): Message[] => texts.map((content, index) => ({ role: index % 2 === 0 ? "user" : "assistant", content }));

interface Target {
  readonly url: string;
  readonly apiKey: string;
  readonly space: string;
}

async function post(target: Target, path: string, body: object, headers: Record<string, string> = {}, signal?: AbortSignal) {
  const response = await fetch(`${target.url}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${target.apiKey}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

const save = (target: Target, session: string, messages: readonly Message[], key?: string, signal?: AbortSignal) =>
  post(target, `/v2/spaces/${target.space}/ingest`, { kind: "conversation", session_id: session, messages, redact_secrets: true }, key === undefined ? {} : { "idempotency-key": key }, signal);

let service: MemoryService;
beforeEach(async () => {
  service = await MemoryService.start();
});
afterEach(() => service.stop());

const live = { url: process.env["MIRABASE_LIVE_API_URL"] ?? "", apiKey: process.env["MIRABASE_LIVE_API_KEY"] ?? "", space: "default" };
if (live.url !== "" && new URL(live.url).hostname !== "127.0.0.1") throw new Error("MIRABASE_LIVE_API_URL must be an engine on 127.0.0.1");

describe.each([["the stand-in", () => service as Target], ...(live.url === "" ? [] : [["the engine", () => live] as const])] as [string, () => Target][])("%s", (_name, target) => {
  const session = `ses_${Date.now()}`;

  test("a repeated save is one Entry; a batch that ends elsewhere, or belongs to another session, is a new one", async () => {
    const at = target();
    const first = await save(at, session, say("a", "b"), `${session}-1`);
    expect(first.status).toBe(202);
    const again = await save(at, session, say("a", "b"), `${session}-1`);
    expect([again.status, again.body["entry_id"], again.body["deduplicated"]]).toEqual([202, first.body["entry_id"], undefined]);
    const otherKey = await save(at, session, say("a", "b"), `${session}-2`);
    expect([otherKey.status, otherKey.body["entry_id"], otherKey.body["deduplicated"]]).toEqual([202, first.body["entry_id"], true]);
    const otherBody = await save(at, session, say("a", "b", "c"), `${session}-1`);
    expect([otherBody.status, otherBody.body["error"].code, otherBody.body["error"].field, otherBody.body["error"].retryable]).toEqual([409, "conflict", "Idempotency-Key", false]);
    const longer = await save(at, session, say("a", "b", "c"), `${session}-3`);
    const elsewhere = await save(at, `${session}-other`, say("a", "b"));
    expect(new Set([first, longer, elsewhere].map((item) => item.body["entry_id"])).size).toBe(3);
  });

  test("two equal saves at the same time are one Entry", async () => {
    const both = await Promise.all([1, 2].map(() => save(target(), session, say("at the same time"), `${session}-both`)));
    expect(both.map((item) => item.status)).toEqual([202, 202]);
    expect(both[0]?.body["entry_id"]).toBe(both[1]?.body["entry_id"]);
  });

  test("it refuses a wrong key, a field it does not know and a batch without text", async () => {
    const { url, space } = target();
    const wrong = await save({ url, space, apiKey: "mb_wrong" }, session, say("x"));
    expect([wrong.status, wrong.body["error"].code, wrong.body["error"].retryable]).toEqual([401, "unauthorized", false]);
    const path = `/v2/spaces/${target().space}/ingest`;
    for (const [field, body] of [
      ["nope", { kind: "conversation", session_id: session, messages: say("x"), nope: 1 }],
      ["messages", { kind: "conversation", session_id: session, messages: say("") }],
    ] as const) {
      const invalid = await post(target(), path, body);
      expect([invalid.status, invalid.body["error"].code, invalid.body["error"].field]).toEqual([422, "validation_error", field]);
    }
    const task = await post(target(), "/v2/retrieval/context", { task: "x", nope: 1 });
    expect([task.status, task.body["error"].field]).toEqual([422, "nope"]);
  });

  test("it reports the secrets it masked, and a recall finds what was saved", async () => {
    const kept = await save(target(), session, say(`the quokka key is sk-ant-api03-${"A".repeat(90)}`));
    expect(kept.body["secrets_redacted"]).toBe(1);
    const pack = await post(target(), "/v2/retrieval/context", { task: "quokka key", purpose: "coding", render: "compact", budget_tokens: 1500 });
    expect(pack.status).toBe(200);
    expect(pack.body["rendered"].text).toContain("quokka key");
    expect(JSON.stringify(pack.body)).not.toContain("AAAA");
  });
});

test("a slow service: what arrived is kept, although the client stopped waiting", async () => {
  service.slow(300);
  await expect(save(service, "s", say("a"), "k", AbortSignal.timeout(50))).rejects.toThrow();
  expect(service.saved).toHaveLength(1);
  const started = Date.now();
  await post(service, "/v2/retrieval/context", { task: "x" });
  expect(Date.now() - started).toBeGreaterThanOrEqual(290);
});

test("a lost answer: repeating the batch leaves one Entry, sending a longer one stores its messages twice", async () => {
  service.loseNextAnswer();
  await expect(save(service, "s", say("a", "b"), "s:1-2")).rejects.toThrow();
  await save(service, "s", say("a", "b"), "s:1-2");
  expect(service.saved).toHaveLength(1);
  await save(service, "s", say("a", "b", "c"), "s:1-3");
  expect(service.saved.map((item) => item.messages.length)).toEqual([2, 3]);
});

test("overlapping saves are counted, and stay open until they are released", async () => {
  const release = service.hold();
  const saves = [save(service, "s", say("a")), save(service, "s", say("a", "b"))];
  await expect.poll(() => service.saves.length).toBe(2);
  expect(service.savesAtOnce).toBe(2);
  let answered = 0;
  for (const item of saves) void item.then(() => (answered += 1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(answered).toBe(0);
  release();
  await Promise.all(saves);

  const other = await MemoryService.start();
  await save(other, "s", say("a"));
  await save(other, "s", say("b"));
  expect(other.savesAtOnce).toBe(1);
  await other.stop();
});

test("a save the client gave up is not counted as waiting: trying it again is one save at a time", async () => {
  const release = service.hold();
  await expect(save(service, "s", say("a"), "k", AbortSignal.timeout(50))).rejects.toThrow();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const again = save(service, "s", say("a"), "k");
  await expect.poll(() => service.saves.length).toBe(2);
  release();
  expect((await again).status).toBe(202);
  expect([service.savesAtOnce, service.saved.length]).toEqual([1, 1]);
});

test("a refused key: every request is recorded and refused until the service accepts it again", async () => {
  service.refuse(403);
  const refused = await save(service, "s", say("a"));
  expect([refused.status, refused.body["error"].required_capability]).toEqual([403, "knowledge:write"]);
  service.refuse(401);
  expect((await post(service, "/v2/retrieval/context", { task: "x" })).status).toBe(401);
  service.accept();
  expect((await save(service, "s", say("a"))).status).toBe(202);
  expect([service.requests.length, service.saved.length]).toEqual([3, 1]);
});

test("credentials: the test sees what left the client, not only what the service kept", async () => {
  const secret = `sk-ant-api03-${"B".repeat(90)}`;
  await save(service, "s", say(`key ${secret}`));
  expect(service.saved[0]?.text).not.toContain(secret);
  expect(service.saved[0]?.messages[0]?.content).toContain(secret);
  expect(json(service.saves[0] as never)["redact_secrets"]).toBe(true);
});
