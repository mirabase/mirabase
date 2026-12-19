/**
 * MemOS: `textual_memory.json` (what a MemCube's textual memory dumps: `{ nodes, edges }`, or a list of
 * `{ id, memory, metadata }`), a MemCube dump folder, and saved MemOS Cloud responses (`memory_detail_list`,
 * `preference_detail_list`, `event_detail_list`, `skill_detail_list`, `tool_memory_detail_list`).
 *
 * By `metadata.memory_type`: long-term and user memories become memories, preference memories become preference
 * memories, tool, skill and raw-file memories become text Entries. Working memory, outer memory and context entries
 * are short-lived and left out, and so are archived and deleted memories.
 *
 * In a MemCube folder only `textual_memory.json` is opened. Its `config.json`, model caches (`*.pickle`) and
 * adapters (`*.adapter`, `*.safetensors`) are listed as left out and never opened.
 */
import { readBundleJson } from "../files.js";
import { type Bundle, entryBase } from "../inputs.js";
import { compact, type Fields, finish, instant, isObject, type Plan, type PlanItem, SkipLog, statement, strings, text, textItem } from "../plan.js";

const MEMORY_TYPES = new Set(["LongTermMemory", "UserMemory"]);
const ENTRY_TYPES = new Set(["ToolSchemaMemory", "ToolTrajectoryMemory", "SkillMemory", "RawFileMemory"]);
const LEFT_OUT: Record<string, string> = { WorkingMemory: "working_memory", OuterMemory: "outer_memory", Context: "context_memory" };

function nodesOf(root: unknown): unknown[] | undefined {
  if (Array.isArray(root)) return root;
  if (isObject(root) && Array.isArray(root.nodes)) return root.nodes;
  return undefined;
}

function node(row: Fields, items: PlanItem[], skipped: SkipLog): void {
  const metadata = isObject(row.metadata) ? row.metadata : {};
  const body = text(row.memory);
  if (body === undefined) return skipped.add("empty");
  const status = text(metadata.status);
  if (status === "archived" || status === "deleted") return skipped.add("archived");
  const type = text(metadata.memory_type) ?? "LongTermMemory";
  const leftOut = LEFT_OUT[type];
  if (leftOut !== undefined) return skipped.add(leftOut);
  const id = text(row.id);
  const owner = text(metadata.user_id);
  const occurredAt = instant(metadata.created_at);
  const meta = compact({
    source_kind: type,
    source_session: text(metadata.session_id),
    source_categories: strings(metadata.tags),
    source_created_at: occurredAt,
    source_updated_at: instant(metadata.updated_at),
  });
  if (ENTRY_TYPES.has(type)) {
    const title = text(metadata.key) ?? Array.from(body.trim().split("\n", 1)[0] ?? "").slice(0, 80).join("");
    items.push(textItem("memos", id, title, body, { owner, occurredAt, meta }));
    return;
  }
  const preference = type === "PreferenceMemory" || text(metadata.preference_type) !== undefined;
  if (!preference && !MEMORY_TYPES.has(type)) return skipped.add("unknown_row");
  items.push(statement("memos", id, body.trim(), { owner, memoryKind: preference ? "preference" : "decision", occurredAt, label: "MemOS memory", meta }));
}

function cloud(root: Fields, items: PlanItem[], skipped: SkipLog): boolean {
  const data = isObject(root.data) ? root.data : root;
  let read = false;
  const list = (name: string): Fields[] => {
    const value = data[name];
    if (!Array.isArray(value)) return [];
    read = true;
    return value.filter((row): row is Fields => {
      if (!isObject(row)) skipped.add("not_an_object");
      return isObject(row);
    });
  };
  const idOf = (row: Fields) => text(row.id) ?? text(row.memory_id);
  const ownerOf = (row: Fields) => text(row.user_id);
  for (const row of list("memory_detail_list")) {
    const key = text(row.memory_key);
    const value = text(row.memory_value) ?? text(row.memory);
    if (value === undefined) {
      skipped.add("empty");
      continue;
    }
    const body = key === undefined ? value : `${key}: ${value}`;
    items.push(statement("memos", idOf(row), body.trim(), { owner: ownerOf(row), occurredAt: instant(row.create_time) ?? instant(row.created_at), label: "MemOS memory", meta: compact({ source_kind: "memory", source_categories: strings(row.tags) }) }));
  }
  for (const row of list("preference_detail_list")) {
    const body = text(row.preference) ?? text(row.memory_value) ?? text(row.memory) ?? text(row.content);
    if (body === undefined) {
      skipped.add("empty");
      continue;
    }
    items.push(statement("memos", idOf(row), body.trim(), { owner: ownerOf(row), memoryKind: "preference", label: "MemOS preference", meta: { source_kind: "preference" } }));
  }
  for (const row of list("event_detail_list")) {
    const body = text(row.memory_value) ?? text(row.memory) ?? text(row.content);
    if (body === undefined) {
      skipped.add("empty");
      continue;
    }
    items.push(textItem("memos", idOf(row), text(row.memory_key) ?? "MemOS event", body, { owner: ownerOf(row), occurredAt: instant(row.event_time) ?? instant(row.create_time), meta: { source_kind: "event" } }));
  }
  for (const name of ["skill_detail_list", "tool_memory_detail_list"]) {
    for (const row of list(name)) {
      const body = text(row.memory_value) ?? text(row.memory) ?? text(row.content);
      if (body === undefined) {
        skipped.add("empty");
        continue;
      }
      items.push(textItem("memos", idOf(row), text(row.memory_key) ?? (name === "skill_detail_list" ? "MemOS skill" : "MemOS tool memory"), body, { owner: ownerOf(row), meta: { source_kind: name.replace("_detail_list", "") } }));
    }
  }
  return read;
}

export function planMemos(root: unknown): Plan {
  const skipped = new SkipLog();
  const items: PlanItem[] = [];
  const nodes = nodesOf(root);
  if (nodes !== undefined) {
    for (const row of nodes) {
      if (!isObject(row)) skipped.add("not_an_object");
      else node(row, items, skipped);
    }
    if (isObject(root) && Array.isArray(root.edges) && root.edges.length > 0) skipped.add("graph_relation", root.edges.length);
  } else if (!(isObject(root) && cloud(root, items, skipped))) {
    throw new Error("Not a MemOS export: expected textual_memory.json ({ nodes, edges }) or a saved MemOS Cloud response.");
  }
  return finish("memos", items, skipped, []);
}

/** A MemCube dump folder: only `textual_memory.json` is opened. */
export function planMemosFolder(bundle: Bundle): Plan {
  const names = bundle.names();
  const textual = names.filter((name) => entryBase(name) === "textual_memory.json");
  if (textual.length === 0) throw new Error(`${bundle.path} holds no textual_memory.json: pass a MemCube dump folder or the file itself.`);
  const plans = textual.map((name) => planMemos(readBundleJson(bundle, name)));
  const skipped = new SkipLog();
  for (const plan of plans) for (const { reason, count } of plan.skipped) skipped.add(reason, count);
  for (const name of names) {
    if (textual.includes(name)) continue;
    const base = entryBase(name).toLowerCase();
    if (base.endsWith(".pickle") || base.endsWith(".adapter") || base.endsWith(".safetensors") || base.endsWith(".bin") || base.endsWith(".pt")) skipped.add("binary_cache");
    else skipped.add("settings_file");
  }
  return finish(
    "memos",
    plans.flatMap((plan) => plan.items),
    skipped,
    plans.flatMap((plan) => plan.notes),
  );
}
