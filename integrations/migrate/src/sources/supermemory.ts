/**
 * Supermemory: saved list responses. `{ memories: [...] }` rows that are the latest version, not forgotten and not
 * past `forgetAfter` become memories (static ones are preferences; inferred ones carry `source_kind: "inferred"`).
 * `{ documents: [...] }` rows with content become text Entries. Chunks are left out. The owner is the row's
 * `namespace`, else its first container tag.
 */
import { compact, type Fields, finish, instant, isObject, type Plan, type PlanItem, SkipLog, statement, strings, text, textItem } from "../plan.js";

function ownerOf(row: Fields, root: Fields): string | undefined {
  return text(row.namespace) ?? strings(row.containerTags)[0] ?? text(root.namespace) ?? strings(root.containerTags)[0];
}

export function planSupermemory(root: unknown, options: { now?: Date | undefined } = {}): Plan {
  if (!isObject(root) && !Array.isArray(root)) throw new Error("Not a Supermemory response: expected `{ memories }` or `{ documents }`.");
  const holder: Fields = Array.isArray(root) ? { memories: root } : root;
  if (!Array.isArray(holder.memories) && !Array.isArray(holder.documents) && !Array.isArray(holder.chunks)) {
    throw new Error("Not a Supermemory response: expected `{ memories }` or `{ documents }`.");
  }
  const now = (options.now ?? new Date()).toISOString();
  const skipped = new SkipLog();
  const items: PlanItem[] = [];
  const notes: string[] = [];
  for (const row of Array.isArray(holder.memories) ? holder.memories : []) {
    if (!isObject(row)) {
      skipped.add("not_an_object");
      continue;
    }
    const body = text(row.memory) ?? text(row.content);
    if (body === undefined) {
      skipped.add("empty");
      continue;
    }
    if (row.isLatest === false) {
      skipped.add("not_latest");
      continue;
    }
    if (row.isForgotten === true) {
      skipped.add("forgotten");
      continue;
    }
    const forgetAfter = instant(row.forgetAfter);
    if (forgetAfter !== undefined && forgetAfter < now) {
      skipped.add("expired");
      continue;
    }
    items.push(
      statement("supermemory", text(row.id), body.trim(), {
        owner: ownerOf(row, holder),
        memoryKind: row.isStatic === true ? "preference" : "decision",
        occurredAt: instant(row.createdAt),
        label: "Supermemory memory",
        meta: compact({
          source_kind: row.isInference === true ? "inferred" : row.isStatic === true ? "static" : undefined,
          source_created_at: instant(row.createdAt),
          source_updated_at: instant(row.updatedAt),
          source_categories: strings(row.containerTags),
        }),
      }),
    );
  }
  for (const row of Array.isArray(holder.documents) ? holder.documents : []) {
    if (!isObject(row)) {
      skipped.add("not_an_object");
      continue;
    }
    const body = text(row.content);
    if (body === undefined) {
      skipped.add("empty");
      continue;
    }
    const system = isObject(row.system) ? row.system : {};
    const created = instant(system.createdAt) ?? instant(row.createdAt);
    items.push(
      textItem("supermemory", text(row.id) ?? text(row.customId), text(row.title) ?? Array.from(body.trim().split("\n", 1)[0] ?? "").slice(0, 80).join(""), body, {
        owner: ownerOf(row, holder),
        occurredAt: created,
        meta: compact({ source_url: text(row.url), source_kind: text(row.type), source_created_at: created, source_categories: strings(row.containerTags) }),
      }),
    );
  }
  if (Array.isArray(holder.chunks)) skipped.add("chunk", holder.chunks.length);
  const pagination = isObject(holder.pagination) ? holder.pagination : undefined;
  const nextCursor = typeof pagination?.nextCursor === "string" && pagination.nextCursor !== "";
  if (nextCursor || pagination?.hasMore === true || (typeof pagination?.currentPage === "number" && typeof pagination.totalPages === "number" && pagination.currentPage < pagination.totalPages)) {
    notes.push("The file is one page of a longer list (its `pagination` says there is more): export the other pages too.");
  }
  return finish("supermemory", items, skipped, notes);
}
