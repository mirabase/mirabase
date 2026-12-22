import type { ContextResponse } from "./generated/operations.js";
import type { RequestOptions } from "./http.js";

/**
 * Citation ids name their source: `f1` a passage of a file, `k1` knowledge, `m1` a memory. A service answers with them
 * only when asked (`Prefer: citations=source`); one that does not know the preference ignores it and answers with
 * `c1`, `c2`, .... Code here takes either: an id is what the response says it is.
 */
const SOURCE_CITATIONS = "citations=source";

/** The headers of a retrieval call. A caller's own `Prefer` is kept; its own `citations=` wins. */
export function preferSourceCitations(headers: RequestOptions["headers"]): Record<string, string> {
  const rest: Record<string, string> = {};
  const preferences: string[] = [];
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (name.trim().toLowerCase() === "prefer") preferences.push(value);
    else rest[name] = value;
  }
  const chosen = preferences.some((value) => /(?:^|[,;])\s*citations\s*=/iu.test(value));
  return { ...rest, prefer: [...preferences, ...(chosen ? [] : [SOURCE_CITATIONS])].join(", ") };
}

/**
 * Every label a model may cite from a pack: its items, and the memory lines, which have a label in the text but no
 * item. They are `m1`, `m2`, ... through the memory view and the memories for the task; a service that answers with
 * `c1` labels the latter `t1`, `t2`, ....
 *
 * No item has a label that the stored text or the task says in brackets itself; the service sees to that. The memory
 * lines are numbered by position, so theirs is left out here when that text, or `asked`, says it: `[m2]` is then a unit.
 */
export function citationLabels(pack: Pick<ContextResponse, "items" | "memory_view" | "memory_for_task">, asked = ""): string[] {
  const view = pack.memory_view?.sections?.length ?? 0;
  const forTask = pack.memory_for_task?.sections?.length ?? 0;
  const numbered = (letter: string, count: number) => Array.from({ length: count }, (_, index) => `${letter}${String(index + 1)}`);
  const said = JSON.stringify([pack.items, pack.memory_view?.sections, pack.memory_for_task?.sections, asked]);
  const quoted = new Set((said.match(MARK) ?? []).flatMap((mark) => mark.match(MARK_ID) ?? []));
  const lines = [...numbered("m", view + forTask), ...numbered("t", forTask)].filter((id) => !quoted.has(id));
  return [...new Set([...pack.items.map((item) => item.citation_id), ...lines])];
}

/** `t` is a memory for the task, and `c` any source, from a service that does not name sources. */
const LABEL = String.raw`[cfkmtx]\d+`;
const ONE_MARK = String.raw`\[\s*${LABEL}(?:\s*[,;]\s*${LABEL})*\s*\]`;
const MARK = new RegExp(ONE_MARK, "gu");
const MARKS = new RegExp(String.raw`(?<![ \t])[ \t]*(?<![\p{L}\p{N}_\]])((?:${ONE_MARK})+)`, "gu");
const MARK_ID = new RegExp(LABEL, "gu");

/**
 * Removes the pack's citation marks (`[f1]`, `[k1, m2]`, `[c1]`) from text that is about to be stored.
 *
 * The context tells the model to cite sources by these labels, so replies carry them. They mean something only within
 * that pack: when the stored text is retrieved later, its `[f1]` would clash with the `[f1]` of the new pack. Only
 * marks present in this pack are removed, and a mark directly after a letter or digit (`row[f1]`) is left alone.
 */
export function withoutCitationMarks(text: string, citationIds: readonly string[]): string {
  if (citationIds.length === 0) return text;
  const known = new Set(citationIds);
  // Spaces before a mark are removed with it (`Friday [f1].` becomes `Friday.`); nothing else changes. The space run is
  // matched from its start (`(?<![ \t])`): otherwise a long run of whitespace without a mark would be rescanned from
  // every position, which is quadratic.
  return text.replace(MARKS, (whole, marks: string) => ((marks.match(MARK_ID) ?? []).every((id) => known.has(id)) ? "" : whole));
}
