import { type ContextItem, type ContextResponse, type Mirabase, MirabaseError } from "@mirabase/sdk";
import type questions from "./questions.json";

export type Question = (typeof questions)[number];
type Passage = Pick<ContextItem, "text" | "version_id" | "path" | "is_current_version" | "freshness" | "flags">;
type Pack = Pick<ContextResponse, "tokens_used" | "budget_tokens" | "pending_processing" | "partial"> & { items: Passage[] };

export const settings = { tier: "fast", render: "json", budget_tokens: 2000 } as const;

// 8 March and Room Indigo are still correct in Harbor's calendar.
const retired = new Map([["/lantern/calendar.md", ["8 March", "Room Indigo"]]]);

export function checkPack(pack: Pack, question: Question, versions: ReadonlyMap<string, string>): string | undefined {
  const { tokens_used: used, budget_tokens: limit } = pack;
  if (!Number.isInteger(used) || !Number.isInteger(limit) || used < 0 || used > limit || used > settings.budget_tokens) {
    return `Invalid token count: ${used} (pack budget ${limit}, requested ${settings.budget_tokens})`;
  }
  if (pack.partial || pack.pending_processing?.entries || pack.items.some((item) => item.freshness === "pending_index")) {
    return "Incomplete retrieval or indexing";
  }
  const current = pack.items.filter((item) =>
    item.is_current_version !== false && !item.flags?.some(({ type }) => type === "stale" || type === "superseded")
  );
  for (const { path, version_id, text } of current) {
    if (!path || !versions.has(path) || versions.get(path) !== version_id) return `Unexpected source: ${path} @ ${version_id}`;
    const stale = retired.get(path)?.find((fact) => text.includes(fact));
    if (stale) return `Retired fact in ${path}: ${stale}`;
  }
  const { expect } = question;
  if (expect) {
    if (!current.some((item) => item.path === expect.path && item.text.includes(expect.text))) {
      return `Missing "${expect.text}" in the current ${expect.path}`;
    }
  } else {
    // An irrelevant passage is fine. Never require an empty pack.
    const invented = question.invented_facts.find((fact) =>
      current.some((item) => item.text.toLowerCase().includes(fact.toLowerCase()))
    );
    if (invented) return `Unsupported evidence: ${invented}`;
  }
}

export function contextProvider(mb: Mirabase, space: string) {
  return {
    id: () => "mirabase-context",
    async callApi(task: string) {
      const start = performance.now();
      try {
        const pack = await mb.context(task, { space, ...settings });
        const ms = performance.now() - start;
        return { output: JSON.stringify(pack), metadata: { tokens: pack.tokens_used, ms } };
      } catch (error) {
        if (error instanceof MirabaseError) return { error: error.message };
        throw error;
      }
    },
  };
}
