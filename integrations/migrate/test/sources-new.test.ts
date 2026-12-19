import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test } from "vitest";

import {
  type Bundle,
  detectSource,
  expandInputs,
  idempotencyKeyOf,
  keyOf,
  looksLikeCredential,
  openArchive,
  openFolder,
  type Plan,
  planChatgptBundle,
  planClaudeBundle,
  planInputs,
  planMemosFolder,
  planSupermemory,
  provenance,
  pullMem0,
  readExport,
  type Source,
  skipLabel,
  splitTopLevelArray,
  summarize,
} from "../src/index.js";
import { folderZip, hindsightArchive } from "./zip-fixture.js";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const at = (name: string) => join(fixtures, name);
const fixture = (name: string): any => JSON.parse(readFileSync(at(name), "utf8"));
const now = new Date("2026-11-26T00:00:00Z");
const skippedOf = (plan: Plan) => Object.fromEntries(plan.skipped.map(({ reason, count }) => [reason, count]));
const load = (source: Source, names: string[], options: Parameters<typeof planInputs>[2] = {}) =>
  planInputs(source, expandInputs(names.map((name) => (name.startsWith("/") ? name : at(name)))), { now, ...options });
const reconciled = (plan: Plan) => plan.read === plan.items.length + plan.skipped.reduce((sum, entry) => sum + entry.count, 0);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mirabase-migrate-new-"));
});
const write = (name: string, bytes: string | Uint8Array): string => {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
};

/** A bundle that records every entry it is asked to read. */
function spy(bundle: Bundle): { bundle: Bundle; read: string[] } {
  const read: string[] = [];
  return {
    read,
    bundle: {
      name: bundle.name,
      path: bundle.path,
      names: () => bundle.names(),
      size: (name) => bundle.size(name),
      read: (name, maxBytes) => {
        read.push(name);
        return bundle.read(name, maxBytes);
      },
      close: () => bundle.close(),
    },
  };
}

describe("auto-detection", () => {
  const expected: Record<string, Source | undefined> = {
    "chatgpt-export": "chatgpt",
    "chatgpt-saved-memories.txt": "chatgpt",
    "chatgpt-sharded": "chatgpt",
    "claude-export": "claude",
    "cognee-cogx": "cognee",
    "cognee-omp": "cognee",
    "generic.jsonl": "generic",
    "graphiti-dump.jsonl": "graphiti",
    "hindsight-bank.json": "hindsight",
    "hindsight-document.json": "hindsight",
    "hindsight-memories-page-1.json": "hindsight",
    "hindsight-memories-page-2.json": "hindsight",
    "hindsight-pages-bundle.json": "hindsight",
    "langgraph-store.jsonl": "langgraph",
    "letta-agent-file-v2.json": "letta",
    "letta-agent-file.json": "letta",
    "letta-backup": "letta",
    "letta-json-user-message.json": "letta",
    "letta-memfs": "letta",
    "letta-messages-api.json": "letta",
    "letta-passages.json": "letta",
    "letta-two-agents-a.json": "letta",
    "letta-two-agents-b.json": "letta",
    "mem0-array.json": "mem0",
    "mem0-export-job.json": "mem0",
    "mem0-list.json": "mem0",
    "mem0-pgvector.jsonl": "mem0",
    "mem0-qdrant-scroll.json": "mem0",
    "mem0-v3-page.json": "mem0",
    "memos-cube": "memos",
    "supermemory-list.json": "supermemory",
    "zep-bundle.json": "zep",
    "zep-edges-v4.json": "zep",
    "zep-incomplete-thread.json": "zep",
    "zep-mixed-list.json": "zep",
    "zep-thread-v3.json": "zep",
    "zep-v4-pages.json": "zep",
  };

  test("every fixture, old and new, is recognised", () => {
    expect(readdirSync(fixtures).sort()).toEqual(Object.keys(expected).sort());
    for (const [name, source] of Object.entries(expected)) {
      const [input] = expandInputs([at(name)]);
      expect([name, detectSource(input as never)?.source]).toEqual([name, source]);
    }
  });

  test("archives are recognised by their entry names", () => {
    const chatgpt = write("export.zip", folderZip(at("chatgpt-export")));
    expect(detectSource({ path: chatgpt, kind: "zip" })).toMatchObject({ source: "chatgpt", confidence: "sure" });
    const claude = write("claude.zip", folderZip(at("claude-export")));
    expect(detectSource({ path: claude, kind: "zip" })).toMatchObject({ source: "claude" });
    const bank = write("bank.zip", hindsightArchive(fixture("hindsight-bank.json")));
    expect(detectSource({ path: bank, kind: "zip" })).toMatchObject({ source: "hindsight", what: "Hindsight bank archive" });
  });

  test("a large file is recognised from its first 256 KiB", () => {
    const rows = Array.from({ length: 4000 }, (_, index) => ({ id: `m${String(index)}`, memory: `Memory number ${String(index)} with some padding text`, user_id: "nora" }));
    const path = write("big.json", JSON.stringify(rows));
    expect(statSync(path).size).toBeGreaterThan(256 * 1024);
    expect(detectSource({ path, kind: "file" })).toMatchObject({ source: "mem0" });
  });

  test("something unknown is not guessed", () => {
    expect(detectSource({ path: write("x.json", '{"hello":"world"}'), kind: "file" })).toBeUndefined();
  });
});

describe("large files", () => {
  test("the array splitter keeps brackets and escapes inside strings", () => {
    const value = [{ a: "]", b: "[{\"x\":1}]" }, "a \\\"quoted\\\" ] string", [1, [2, [3]]], { nested: { list: ["}", "{"] } }, null, 4.5];
    expect([...splitTopLevelArray(Buffer.from(JSON.stringify(value)))]).toEqual(value);
    expect([...splitTopLevelArray(Buffer.from(`  \n${JSON.stringify(value, null, 2)}\n`))]).toEqual(value);
    expect([...splitTopLevelArray(Buffer.from('{"not":"an array"}'))]).toEqual([{ not: "an array" }]);
    expect([...splitTopLevelArray(Buffer.from("[]"))]).toEqual([]);
  });

  test("a 70 MiB export is read row by row", () => {
    const row = JSON.stringify({ id: "x", memory: "y".repeat(1000), user_id: "nora" });
    const count = Math.ceil((70 * 1024 * 1024) / (row.length + 1));
    const path = join(dir, "huge.json");
    writeFileSync(path, `[${Array.from({ length: count }, () => row).join(",")}]`);
    expect(statSync(path).size).toBeGreaterThan(64 * 1024 * 1024);
    const rows = readExport(path) as unknown[];
    expect(rows).toHaveLength(count);
    expect(rows[count - 1]).toEqual(JSON.parse(row));
  });

  test("JSON Lines with a byte order mark and blank lines", () => {
    expect(readExport(write("rows.jsonl", '﻿{"a":1}\n\n{"a":2}\r\n'))).toEqual([{ a: 1 }, { a: 2 }]);
  });
});

describe("inputs", () => {
  test("an unexpanded glob is matched against its folder; a miss is named", () => {
    write("a-1.json", "[]");
    write("a-2.json", "[]");
    write("b.json", "[]");
    expect(expandInputs([join(dir, "a-*.json")]).map((input) => input.path)).toEqual([join(dir, "a-1.json"), join(dir, "a-2.json")]);
    expect(() => expandInputs([join(dir, "z-*.json")])).toThrow(/no file matches/u);
    expect(() => expandInputs([join(dir, "nope.json")])).toThrow(/nope.json: no such file./u);
  });

  test("folders and archives are told apart from files", () => {
    const zip = write("x.zip", folderZip(at("letta-memfs")));
    expect(expandInputs([dir, zip, at("mem0-array.json")]).map((input) => input.kind)).toEqual(["dir", "zip", "file"]);
  });
});

describe("Mem0, fixed", () => {
  test("the export job's file is read, with a note that the list can be incomplete", () => {
    const plan = load("mem0", ["mem0-export-job.json"]);
    expect(plan.items.map((item) => (item.type === "memory" ? item.text : ""))).toEqual(["Prefers aisle seats", "Allergic to penicillin", "Runs a bakery in Ghent"]);
    expect(plan.items[0]).toMatchObject({ memoryKind: "preference", meta: { source_categories: ["travel"] } });
    expect(plan.notes.join(" ")).toContain("`mirabase-migrate pull mem0` reads the full list");
  });

  test("vector store dumps: Qdrant scroll and pgvector rows", () => {
    const qdrant = load("mem0", ["mem0-qdrant-scroll.json"]);
    expect(qdrant.items.map((item) => [item.owner, item.sourceId, item.type === "memory" ? item.text : ""])).toEqual([
      ["sofia", "6f0c3b9e-1111-4c1e-9d10-000000000001", "Likes jazz on Sunday mornings"],
      ["sofia", "6f0c3b9e-1111-4c1e-9d10-000000000002", "Commutes by bike"],
      ["run:onboarding-7", "6f0c3b9e-1111-4c1e-9d10-000000000003", "Works night shifts at the hospital"],
    ]);
    expect(qdrant.items[0]).toMatchObject({ occurredAt: "2026-04-01T17:00:00.000Z", meta: { mem0_category: "music" } });
    expect(qdrant.items[1]?.meta).toMatchObject({ source_agent: "travel-agent" });
    expect(JSON.stringify(qdrant.items)).not.toContain("lemmatized");
    const pg = load("mem0", ["mem0-pgvector.jsonl"]);
    expect(pg.items.map((item) => [item.owner, item.meta])).toEqual([
      ["tariq", expect.objectContaining({ source_role: "user" })],
      ["tariq", expect.objectContaining({ source_actor: "tariq" })],
    ]);
  });

  test("a page that is not the last says how many memories are missing; flat metadata and synthesized rows are carried", () => {
    const plan = load("mem0", ["mem0-v3-page.json"]);
    expect(plan.notes).toContain("2 of 3 memories are in these files: export the other pages too.");
    expect(plan.items[0]).toMatchObject({ memoryKind: "preference", meta: { mem0_source: "chat", mem0_confidence: "high", source_updated_at: "2026-05-02T00:00:00.000Z" } });
    expect(plan.items[1]).toMatchObject({ memoryKind: "progress", meta: { source_kind: "synthesized" } });
  });

  test("exactly 100 rows without paging are flagged as possibly cut off", () => {
    const rows = Array.from({ length: 100 }, (_, index) => ({ id: `r${String(index)}`, memory: `Fact ${String(index)}`, user_id: "nora" }));
    expect(load("mem0", [write("rows.json", JSON.stringify(rows))]).notes.join(" ")).toContain("Exactly 100 rows");
  });
});

describe("Zep and Graphiti, fixed", () => {
  test("a list that mixes facts, messages and nodes: chat rows become a conversation, never memories", () => {
    const plan = load("zep", ["zep-mixed-list.json"]);
    expect(plan.items.map((item) => item.type)).toEqual(["memory", "conversation"]);
    expect(plan.items[1]).toMatchObject({ sessionId: "zep-run-log", messages: [{ role: "user", content: "I ran 20 km today." }, { role: "assistant" }] });
    expect(skippedOf(plan)).toEqual({ zep_derived_summary: 1 });
    expect(reconciled(plan)).toBe(true);
  });

  test("v4 pages: users and threads name the owner of messages and facts that carry only a uuid", () => {
    const plan = load("zep", ["zep-v4-pages.json"]);
    expect(plan.items.map((item) => [item.type, item.owner])).toEqual([
      ["conversation", "ravi"],
      ["memory", "ravi"],
    ]);
    // reference_time wins over created_at; a role that is not one of the five is kept from role_type.
    expect(plan.items[0]).toMatchObject({ messages: [{ timestamp: "2026-07-09T08:00:00.000Z" }, { role: "assistant" }] });
    expect(plan.items[1]?.meta).toMatchObject({ source_kind: "TRAINS_FOR", source_episodes: ["ep-1"] });
    expect(skippedOf(plan)).toEqual({ zep_user_record: 1, zep_thread_record: 1, zep_derived_summary: 1 });
  });

  test("a thread page with fewer messages than its total says so", () => {
    expect(load("zep", ["zep-incomplete-thread.json"]).notes).toContain("2 of 5 messages of thread long-chat are in these files: export the other pages too.");
  });

  test("an unknown role is kept as written", () => {
    const plan = load("zep", [write("t.json", JSON.stringify({ thread_id: "t", messages: [{ role: "Coach", content: "Run easy." }] }))]);
    expect(plan.items[0]).toMatchObject({ messages: [{ role: "Coach", content: "Run easy." }] });
  });

  test("Graphiti: chat episodes become one conversation per group, current facts memories, ended facts dated texts with --include-history", () => {
    const plan = load("graphiti", ["graphiti-dump.jsonl"]);
    expect(plan.source).toBe("graphiti");
    expect(plan.items.map((item) => [item.type, item.owner])).toEqual([
      ["memory", "household"],
      ["memory", "studio"],
      ["text", "household"],
      ["conversation", "household"],
    ]);
    expect(plan.items[3]).toMatchObject({ sessionId: "graphiti-household", messages: [{ role: "Lena", content: "We need a new kettle." }, { role: "assistant", content: "The blue one is on sale." }] });
    expect(skippedOf(plan)).toEqual({ fact_no_longer_valid: 1 });
    expect(provenance(plan.items[0] as never, "graphiti")).toMatchObject({ imported_from: "graphiti", source_kind: "NEEDS" });
    const history = load("graphiti", ["graphiti-dump.jsonl"], { includeHistory: true });
    expect(history.items.find((item) => item.type === "text" && item.title.startsWith("Earlier fact"))).toMatchObject({
      title: "Earlier fact (ended 2026-05-03)",
      text: "The household owns a red kettle",
      sourceId: "edge-2",
    });
  });
});

describe("Letta, fixed", () => {
  test("renumbered agent files are named after their agent and keep their 0.11.7 keys", () => {
    const plan = load("letta", ["letta-two-agents-a.json", "letta-two-agents-b.json"]);
    expect(plan.items.map((item) => [item.type, item.owner, item.type === "conversation" ? item.sessionId : item.type === "file" ? item.path : ""])).toEqual([
      ["file", "agent:garden-planner", "/imports/letta/Garden-Planner/human.md"],
      ["conversation", "agent:garden-planner", "letta-garden-planner"],
      ["file", "agent:recipe-coach", "/imports/letta/Recipe-Coach/human.md"],
      ["conversation", "agent:recipe-coach", "letta-recipe-coach"],
    ]);
    const conversation = plan.items[1];
    expect(conversation?.aliases).toContain(
      keyOf("letta", "conversation", "letta-agent-0#0", JSON.stringify([{ role: "user", content: "Remind me to water on Fridays.", timestamp: "2026-09-01T09:00:00.000Z" }, { role: "assistant", content: "Noted.", timestamp: "2026-09-01T09:00:03.000Z" }])),
    );
    expect(plan.items[0]).toMatchObject({ text: '---\ndescription: "What the agent knows about the user"\n---\n\nGardener: Ines. Grows tomatoes on a balcony.\n' });
  });

  test("--name overrides the agent id", () => {
    const plan = load("letta", ["letta-two-agents-a.json"], { agentName: "balcony" });
    expect(plan.items.map((item) => item.owner)).toEqual(["agent:balcony", "agent:balcony"]);
  });

  test("a user message whose body is JSON is kept unless it is a runtime event", () => {
    const plan = load("letta", ["letta-json-user-message.json"]);
    expect(plan.items[0]).toMatchObject({
      messages: [
        { role: "user", content: "Book the dentist for Tuesday." },
        { role: "user", content: '{"order": 1042, "status": "late"}' },
        { role: "assistant", content: "Booked for Tuesday at 10." },
      ],
    });
    expect(skippedOf(plan)).toEqual({ event_heartbeat: 1, event_login: 1 });
  });

  test("a memory folder: every Markdown file as it is, frontmatter included", () => {
    const plan = load("letta", ["letta-memfs"]);
    expect(plan.items.map((item) => (item.type === "file" ? item.path : ""))).toEqual(["/imports/letta/letta-memfs/MEMORY.md", "/imports/letta/letta-memfs/human.md", "/imports/letta/letta-memfs/projects/garden.md"]);
    expect(plan.items[1]).toMatchObject({ owner: "agent:letta-memfs", text: readFileSync(at("letta-memfs/human.md"), "utf8") });
    const zipped = planInputs("letta", expandInputs([write("memfs.zip", folderZip(at("letta-memfs")))]), { agentName: "beekeeper" });
    expect(zipped.items.map((item) => item.owner)).toEqual(["agent:beekeeper", "agent:beekeeper", "agent:beekeeper"]);
  });

  test("a Cloud backup folder: memory files and the runs' messages in order", () => {
    const plan = load("letta", ["letta-backup"]);
    expect(plan.items.map((item) => (item.type === "file" ? item.path : item.type))).toEqual(["/imports/letta/letta-backup/human.md", "/imports/letta/letta-backup/persona.md", "conversation"]);
    expect(plan.items[2]).toMatchObject({
      messages: [{ content: "How many jars for Saturday?" }, { content: "Bring forty jars, as last week." }, { content: "Candles sold out." }, { content: "Noted: make more candles." }],
    });
    expect(skippedOf(plan)).toMatchObject({ message_reasoning_message: 1, settings_file: 2 });
  });
});

describe("Hindsight, fixed", () => {
  const sessions = [
    { name: "data\\sessions.json", data: JSON.stringify([{ session_id: "s-1", title: "Refund call", document_id: "ticket-4812" }]) },
    {
      name: "data\\session_turns.json",
      data: JSON.stringify([
        { session_id: "s-1", seq: 2, role: "assistant", text: "Refund issued.", message_id: "t-2", created_at: "2026-10-04T14:31:00Z" },
        { session_id: "s-1", seq: 1, role: "user", text: "Where is my refund?", message_id: "t-1", created_at: "2026-10-04T14:30:00Z" },
      ]),
    },
  ];

  test("sessions become conversations in order, and the document they saved into is imported once", () => {
    const plan = planInputs("hindsight", expandInputs([write("bank.zip", hindsightArchive(fixture("hindsight-bank.json"), sessions))]));
    const chat = plan.items.find((item) => item.type === "conversation");
    expect(chat).toMatchObject({ sessionId: "hindsight-support-team-s-1", title: "Refund call", messages: [{ role: "user", id: "t-1" }, { role: "assistant", content: "Refund issued." }] });
    expect(plan.items.filter((item) => item.type === "text").map((item) => item.sourceId)).toEqual(["notes/2026-10 retro"]);
    expect(skippedOf(plan)).toMatchObject({ session_document: 1 });
  });

  test("--bank with an archive is refused; a manifest without a document count is not checked", () => {
    const bank = write("bank.zip", hindsightArchive(fixture("hindsight-bank.json")));
    expect(() => planInputs("hindsight", expandInputs([bank]), { bank: "other" })).toThrow("--bank applies to memory list pages; an archive names its own bank.");
    const loose = fixture("hindsight-bank.json");
    delete loose.manifest.document_count;
    const plan = planInputs("hindsight", expandInputs([write("loose.zip", hindsightArchive(loose))]));
    expect(plan.notes.join(" ")).not.toContain("0 documents");
  });

  test("pages become files under the bank", () => {
    const plan = load("hindsight", ["hindsight-pages-bundle.json"]);
    expect(plan.items.map((item) => (item.type === "file" ? [item.path, item.owner] : []))).toEqual([
      ["/imports/hindsight/support-team/pages/index.md", "support-team"],
      ["/imports/hindsight/support-team/pages/policies/refunds.md", "support-team"],
    ]);
  });

  test("--owner-from-tag files facts under the user their tag names", () => {
    const plan = load("hindsight", ["hindsight-memories-page-1.json", "hindsight-memories-page-2.json"], { bank: "support-team", ownerFromTag: "user:" });
    expect(new Set(plan.items.map((item) => item.owner)).size).toBeGreaterThan(0);
    for (const item of plan.items) expect(item.meta).toHaveProperty("source_bank", "support-team");
  });
});

describe("generic", () => {
  test("messages, memories and documents from JSON Lines", () => {
    const plan = load("generic", ["generic.jsonl"]);
    expect(plan.items.map((item) => [item.type, item.owner])).toEqual([
      ["memory", "amara"],
      ["memory", "amara"],
      ["text", "amara"],
      ["conversation", "amara"],
    ]);
    expect(plan.items[0]).toMatchObject({ memoryKind: "preference", meta: { source_categories: ["music"] }, occurredAt: "2026-07-01T00:00:00.000Z" });
    expect(plan.items[1]).toMatchObject({ memoryKind: "progress" });
    expect(plan.items[3]).toMatchObject({ sessionId: "generic-lessons", messages: [{ id: "g-1" }, { id: "g-2", timestamp: "2026-08-01T09:00:04.000Z" }] });
  });

  test("a folder of Markdown and text files", () => {
    const plan = load("generic", ["letta-memfs"]);
    expect(plan.items.map((item) => (item.type === "file" ? item.path : ""))).toEqual(["/imports/letta-memfs/MEMORY.md", "/imports/letta-memfs/human.md", "/imports/letta-memfs/projects/garden.md"]);
  });
});

describe("ChatGPT", () => {
  test("the branch last shown, without system, tool, hidden or reasoning messages; custom instructions as preferences", () => {
    const plan = load("chatgpt", ["chatgpt-export"]);
    const trip = plan.items.find((item) => item.type === "conversation" && item.sessionId === "chatgpt-6750a1b2-0001");
    expect(trip).toMatchObject({
      title: "Field trip",
      meta: { source_project: "g-p-6750abc" },
      messages: [
        { role: "user", content: "Plan a field trip for 30 students.", id: "u1", timestamp: "2025-10-09T08:53:30.000Z" },
        { role: "assistant", content: "Visit the science museum  on a Tuesday.", id: "a1" },
        { role: "user", content: "Thanks, book Tuesday." },
      ],
    });
    expect(JSON.stringify(plan.items)).not.toContain("regenerated");
    expect(plan.items.filter((item) => item.type === "memory").map((item) => [item.type === "memory" ? item.memoryKind : "", item.type === "memory" ? item.text : ""])).toEqual([
      ["preference", "I teach chemistry in Porto."],
      ["preference", "Answer briefly, in metric units."],
    ]);
    const sheet = plan.items.find((item) => item.type === "conversation" && item.sessionId === "chatgpt-6750a1b2-0002");
    expect(sheet).toMatchObject({ messages: [{ content: "Sum the column in this sheet." }, { content: "The total is 412." }] });
    expect(reconciled(plan)).toBe(true);
  });

  test("the account files are never opened, in a folder or a ZIP", () => {
    for (const watched of [spy(openFolder(at("chatgpt-export"))), spy(openArchive(write("export.zip", folderZip(at("chatgpt-export")))))]) {
      const plan = planChatgptBundle(watched.bundle);
      expect(watched.read).toEqual(["conversations.json"]);
      expect(JSON.stringify(plan)).not.toContain("never-read");
    }
  });

  test("a sharded export is read in order and checked against its manifest", () => {
    const sharded = load("chatgpt", ["chatgpt-sharded"]);
    expect(sharded.items.map((item) => item.key)).toEqual(load("chatgpt", ["chatgpt-export"]).items.map((item) => item.key));
    const broken = join(dir, "broken");
    mkdirSync(broken);
    for (const name of ["conversations-000.json", "export_manifest.json"]) writeFileSync(join(broken, name), readFileSync(at(`chatgpt-sharded/${name}`)));
    expect(() => planInputs("chatgpt", expandInputs([broken]))).toThrow(/The export is incomplete: its manifest lists 2 conversation files/u);
  });

  test("a ZIP of the export reads like its folder", () => {
    const zipped = planInputs("chatgpt", expandInputs([write("export.zip", folderZip(at("chatgpt-export")))]));
    expect(zipped.items.map((item) => item.key)).toEqual(load("chatgpt", ["chatgpt-export"]).items.map((item) => item.key));
  });

  test("a pasted list of saved memories: one per line", () => {
    const plan = load("chatgpt", ["chatgpt-saved-memories.txt"]);
    expect(plan.items.map((item) => (item.type === "memory" ? item.text : ""))).toEqual(["Teaches chemistry in Porto", "Prefers metric units", "Has a field trip in October"]);
  });
});

describe("Claude", () => {
  test("the newest branch of each conversation, attachments, projects and memory; users.json is never read", () => {
    const watched = spy(openFolder(at("claude-export")));
    const plan = planClaudeBundle(watched.bundle);
    expect(watched.read.some((name) => /users\.json|login_history/u.test(name))).toBe(false);
    expect(JSON.stringify(plan)).not.toContain("never-read");
    const chat = plan.items.find((item) => item.type === "conversation");
    expect(chat).toMatchObject({
      sessionId: "claude-c0a1-0001",
      title: "Kitchen renovation",
      messages: [
        { role: "user", content: "Which tiles for a small kitchen?" },
        { role: "assistant", content: "Large light tiles make it look bigger." },
        { role: "user", content: "And the grout?" },
        { role: "assistant", content: "Use a warm grey grout." },
      ],
    });
    expect(JSON.stringify(chat)).not.toContain("first answer");
    expect(plan.items.filter((item) => item.type === "file").map((item) => (item.type === "file" ? item.path : ""))).toEqual([
      "/imports/claude/memory/kitchen/preferences.md",
      "/imports/claude/projects/Renovation/instructions.md",
      "/imports/claude/projects/Renovation/budget.md",
    ]);
    expect(plan.items.filter((item) => item.type === "text").map((item) => (item.type === "text" ? item.title : ""))).toEqual([
      "floorplan.txt (attachment)",
      "Claude memory",
      "Claude project memory p-1",
    ]);
    expect(skippedOf(plan)).toMatchObject({ starter_project: 1, settings_file: 1, message_thinking: 1 });
  });

  test("naming users.json directly is refused", () => {
    expect(() => load("claude", ["claude-export/users.json"])).toThrow(/never read/u);
  });
});

describe("LangGraph and LangMem", () => {
  test("memories by content, other values as JSON files, expired rows left out", () => {
    const plan = load("langgraph", ["langgraph-store.jsonl"]);
    expect(plan.items.map((item) => [item.type, item.owner, item.sourceId])).toEqual([
      ["memory", "kofi", "memories.kofi/m-1"],
      ["memory", "kofi", "memories.kofi/m-2"],
      ["file", "kofi", "profiles.kofi/profile"],
    ]);
    expect(plan.items[2]).toMatchObject({ path: "/imports/langgraph/profiles/kofi/profile.md" });
    expect(plan.items[2]?.type === "file" ? plan.items[2].text : "").toContain('"timezone": "Africa/Accra"');
    expect(skippedOf(plan)).toEqual({ expired: 1 });
  });
});

describe("MemOS", () => {
  test("memory types map to memories, preferences and texts; only textual_memory.json is opened", () => {
    const watched = spy(openFolder(at("memos-cube")));
    const plan = planMemosFolder(watched.bundle);
    expect(watched.read).toEqual(["textual_memory.json"]);
    expect(plan.items.map((item) => [item.type, item.type === "memory" ? item.memoryKind : item.type === "text" ? item.title : ""])).toEqual([
      ["memory", "decision"],
      ["memory", "preference"],
      ["text", "Weather lookups"],
    ]);
    expect(plan.items[0]).toMatchObject({ owner: "yusuf", meta: { source_session: "s-1", source_categories: ["home"] }, occurredAt: "2026-04-01T00:00:00.000Z" });
    expect(skippedOf(plan)).toMatchObject({ working_memory: 1, archived: 1, binary_cache: 1, settings_file: 1 });
    expect(reconciled(plan)).toBe(true);
  });
});

describe("Supermemory", () => {
  test("latest, unforgotten memories; static ones as preferences; documents as texts", () => {
    const plan = load("supermemory", ["supermemory-list.json"]);
    expect(plan.items.map((item) => [item.type, item.sourceId, item.type === "memory" ? item.memoryKind : ""])).toEqual([
      ["memory", "sm-1", "decision"],
      ["memory", "sm-2", "preference"],
      ["memory", "sm-4", "decision"],
      ["text", "doc-1", ""],
    ]);
    expect(plan.items[2]?.meta).toMatchObject({ source_kind: "inferred" });
    expect(plan.items[3]).toMatchObject({ owner: "elif", occurredAt: "2026-08-20T00:00:00.000Z", meta: { source_url: "https://example.com/offsite" } });
    expect(skippedOf(plan)).toEqual({ not_latest: 1, expired: 1 });
  });

  test("a page whose pagination carries a nextCursor is reported as one page of a longer list", () => {
    const page = { memories: [{ id: "sm-9", memory: "Elif bikes to work", namespace: "elif" }], pagination: { nextCursor: "abc" } };
    expect(planSupermemory(page).notes.join(" ")).toContain("one page of a longer list");
    expect(planSupermemory({ ...page, pagination: {} }).notes.join(" ")).not.toContain("one page of a longer list");
  });
});

describe("Cognee", () => {
  test("an Open Memory Protocol export: one text per memory, forgotten and superseded ones left out", () => {
    const plan = load("cognee", ["cognee-omp"]);
    expect(plan.items.map((item) => (item.type === "text" ? [item.title, item.text] : []))).toEqual([
      ["Allergy", "Noor is allergic to walnuts."],
      ["Office", "Noor works from the Amsterdam office."],
    ]);
    expect(skippedOf(plan)).toEqual({ superseded: 1, tombstone: 1 });
  });

  test("a COGX archive: memories, current facts, episodes as conversations; ended facts with --include-history", () => {
    const plan = load("cognee", ["cognee-cogx"]);
    expect(plan.items.map((item) => [item.type, item.owner])).toEqual([
      ["conversation", "noor"],
      ["memory", "noor"],
      ["memory", "noor"],
    ]);
    expect(skippedOf(plan)).toEqual({ graph_node: 1, fact_no_longer_valid: 1 });
    const history = load("cognee", ["cognee-cogx"], { includeHistory: true });
    expect(history.items.find((item) => item.type === "text")).toMatchObject({ title: "Earlier fact (ended 2026-10-05)", sourceId: "cf-2" });
  });
});

describe("credentials", () => {
  test.each([
    "-----BEGIN RSA PRIVATE KEY-----",
    "key sk-abcdefghijklmnopqrstuvwx",
    "AKIAABCDEFGHIJKLMNOP",
    `token ghp_${"a".repeat(36)}`,
    "xoxb-1234-abcdefgh",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
    "Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
    "my password is pa55word",
    "API_KEY=abcd1234",
  ])("%s looks like a credential", (value) => {
    expect(looksLikeCredential(value)).toBe(true);
  });

  test.each(["Prefers window seats", "The token ring network was retired", "Password reset emails go to support"])("%s does not", (value) => {
    expect(looksLikeCredential(value)).toBe(false);
  });
});

describe("labels", () => {
  test("every code a fixture produces has a plain phrase", () => {
    const plans: Plan[] = [];
    for (const name of readdirSync(fixtures)) {
      const [input] = expandInputs([at(name)]);
      const found = detectSource(input as never);
      if (found === undefined) continue;
      try {
        plans.push(planInputs(found.source, [input as never], { now, includeHistory: false }));
      } catch {
        // Single memory list pages are incomplete on their own.
      }
    }
    for (const plan of plans) for (const { reason } of plan.skipped) expect([reason, skipLabel(reason)]).not.toEqual([reason, reason.replaceAll("_", " ")]);
    expect(skipLabel("message_role_critic")).toBe('messages from the role "critic"');
  });

  test("reading a fixture never breaks read = items + left out", () => {
    for (const name of readdirSync(fixtures)) {
      const [input] = expandInputs([at(name)]);
      const found = detectSource(input as never);
      if (found === undefined) continue;
      let plan: Plan;
      try {
        plan = planInputs(found.source, [input as never], { now });
      } catch {
        continue;
      }
      expect([name, reconciled(plan)]).toEqual([name, true]);
      expect(summarize(plan).read).toBe(plan.read);
    }
  });
});

describe("pull mem0", () => {
  const KEY = "m0-test-0000000000000000000000000000";
  const pages: Record<string, unknown> = {
    "GET /v1/ping/": { status: "ok" },
    "GET /v1/entities/": { count: 3, next: "https://api.mem0.ai/v1/entities/?page=2", previous: null, results: [{ id: "e1", name: "nora", type: "user" }, { id: "e2", name: "helpdesk", type: "agent" }] },
    "GET /v1/entities/?page=2": { count: 3, next: null, previous: null, results: [{ id: "e3", name: "x", type: "unknown" }] },
    'POST /v3/memories/?page=1&page_size=200 {"filters":{"user_id":"nora"},"show_expired":true}': { count: 3, next: "https://api.mem0.ai/v3/memories/?page=2&page_size=200", results: [{ id: "m1", memory: "Likes tea", user_id: "nora" }, { id: "m2", memory: "Lives in Oslo", user_id: "nora" }] },
    'POST /v3/memories/?page=2&page_size=200 {"filters":{"user_id":"nora"},"show_expired":true}': { count: 3, next: null, results: [{ id: "m3", memory: "Has a cat", user_id: "nora" }] },
    'POST /v3/memories/?page=1&page_size=200 {"filters":{"agent_id":"helpdesk"},"show_expired":true}': { count: 2, next: null, results: [{ id: "m1", memory: "Likes tea", user_id: "nora" }, { id: "m4", memory: "Answers in French", agent_id: "helpdesk" }] },
  };
  const fake = (override: (key: string, attempt: number) => Response | undefined = () => undefined) => {
    const seen: string[] = [];
    const counts = new Map<string, number>();
    const fetch = (async (url: string, init: RequestInit) => {
      const parsed = new URL(url);
      const key = `${init.method ?? "GET"} ${parsed.pathname}${parsed.search}${init.body === undefined ? "" : ` ${String(init.body)}`}`;
      seen.push(key);
      expect((init.headers as Record<string, string>).Authorization).toBe(`Token ${KEY}`);
      const attempt = (counts.get(key) ?? 0) + 1;
      counts.set(key, attempt);
      const special = override(key, attempt);
      if (special !== undefined) return special;
      const body = pages[key];
      return body === undefined ? new Response("{}", { status: 404 }) : new Response(JSON.stringify(body), { status: 200 });
    }) as typeof globalThis.fetch;
    return { fetch, seen };
  };

  test("pages through every entity, dedupes by id, and saves a private JSON Lines file without the key", async () => {
    const out = join(dir, "mem0.jsonl");
    const lines: string[] = [];
    const { fetch } = fake();
    const result = await pullMem0({ key: KEY, out, fetch, sleep: async () => undefined, log: (line) => lines.push(line) });
    expect(result).toEqual({ entities: 2, memories: 4, file: out });
    const rows = readFileSync(out, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(rows.map((row) => [row.id, row._entity])).toEqual([
      ["m1", { type: "user", id: "nora" }],
      ["m2", { type: "user", id: "nora" }],
      ["m3", { type: "user", id: "nora" }],
      ["m4", { type: "agent", id: "helpdesk" }],
    ]);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(lines).toContain("  user nora: 3/3");
    expect(lines.at(-1)).toBe(`Next: mirabase-migrate mem0 ${out}`);
    expect(`${readFileSync(out, "utf8")}${lines.join("\n")}`).not.toContain(KEY);
    // The pulled file plans like any other Mem0 list.
    const plan = planInputs("mem0", expandInputs([out]));
    expect(plan.items.map((item) => item.owner)).toEqual(["nora", "nora", "nora", "agent:helpdesk"]);
    await expect(pullMem0({ key: KEY, out, fetch, sleep: async () => undefined })).rejects.toThrow(/EEXIST/u);
  });

  test("a next page on another host is refused", async () => {
    const { fetch } = fake((key) => (key === "GET /v1/entities/" ? new Response(JSON.stringify({ next: "https://evil.example/v1/entities/?page=2", results: [] }), { status: 200 }) : undefined));
    await expect(pullMem0({ key: KEY, out: join(dir, "x.jsonl"), fetch, sleep: async () => undefined })).rejects.toThrow(/another host \(https:\/\/evil\.example\)/u);
  });

  test("a rate limit is waited out; a refused key stops with method, path and status only", async () => {
    const waits: number[] = [];
    const limited = fake((key, attempt) => (key === "GET /v1/ping/" && attempt === 1 ? new Response("{}", { status: 429, headers: { "retry-after": "3" } }) : undefined));
    await pullMem0({ key: KEY, out: join(dir, "a.jsonl"), fetch: limited.fetch, sleep: async (ms) => void waits.push(ms) });
    expect(waits).toEqual([3000]);
    const refused = fake((key) => (key === "GET /v1/ping/" ? new Response('{"detail":"bad"}', { status: 401 }) : undefined));
    const error = await pullMem0({ key: KEY, out: join(dir, "b.jsonl"), fetch: refused.fetch, sleep: async () => undefined }).catch((caught: Error) => caught);
    expect(String(error)).toContain("GET /v1/ping/: 401. Check the key.");
    expect(String(error)).not.toContain(KEY);
  });
});

describe("idempotency keys", () => {
  test("a changed item, or the tail of a grown conversation, gets a key of its own", () => {
    const base = idempotencyKeyOf("mem0", "k", "d1");
    expect(base).toMatch(/^migrate-mem0-[0-9a-f]{40}$/u);
    expect(idempotencyKeyOf("mem0", "k", "d2")).not.toBe(base);
    expect(idempotencyKeyOf("mem0", "k", "d1", 3)).not.toBe(base);
  });
});
