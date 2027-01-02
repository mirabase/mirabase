// Compares a result with the answer key of a synthetic library: node evaluation/score.mjs <library.json> <result.json>
import { readFileSync } from "node:fs";

export function score(library, result) {
  const keyOf = new Map(library.entries.map((entry) => [entry.path ?? entry.title, entry]));
  const rowOf = new Map(result.rows.map((row) => [keyOf.get(row.path ?? row.title)?.id, row]));
  const idOf = new Map([...rowOf].map(([id, row]) => [row.id, id]));
  const pairKey = (a, b) => [a, b].sort().join(" ");
  const squeeze = (text) => text.replace(/\s+/gu, "");
  // Two entries can be reported for several statements; a contradiction among them counts first.
  const rank = { contradiction: 0, changed: 1, compatible: 2 };
  const reported = new Map();
  for (const { sides, verdict } of result.contradictions?.pairs ?? []) {
    const id = pairKey(...sides.map((side) => idOf.get(side.entry)));
    if (!reported.has(id) || rank[verdict] < rank[reported.get(id)]) reported.set(id, verdict);
  }
  const inTable = ({ entry, quote }) => rowOf.get(entry)?.statements.some((statement) => squeeze(statement.quote).includes(squeeze(quote)) || squeeze(quote).includes(squeeze(statement.quote))) ?? false;
  const planted = library.pairs.map((pair) => ({ id: pair.id, verdict: pair.verdict, type: pair.type, inTable: inTable(pair.a) && inTable(pair.b), found: reported.get(pairKey(pair.a.entry, pair.b.entry)) ?? "not reported" }));
  const real = planted.filter((pair) => pair.verdict === "contradiction");
  const alike = planted.filter((pair) => pair.verdict === "compatible");
  const known = new Set(library.pairs.map((pair) => pairKey(pair.a.entry, pair.b.entry)));

  const topicOf = new Map((result.topics?.topics ?? []).flatMap((topic, at) => topic.entries.map((id) => [idOf.get(id), at])));
  let both = 0, together = 0, belong = 0;
  library.entries.forEach((a, at) => {
    for (const b of library.entries.slice(at + 1)) {
      const same = topicOf.has(a.id) && topicOf.get(a.id) === topicOf.get(b.id);
      together += same;
      belong += a.topic === b.topic;
      both += same && a.topic === b.topic;
    }
  });
  const judged = library.entries.filter((entry) => rowOf.has(entry.id));
  return {
    read: `${judged.length} of ${library.entries.length}`,
    contradictionsFound: `${real.filter((pair) => pair.found === "contradiction").length} of ${real.length}`,
    lookAlikesReportedAsContradictions: `${alike.filter((pair) => pair.found === "contradiction").length} of ${alike.length}`,
    otherPairsReportedAsContradictions: [...reported].filter(([id, verdict]) => verdict === "contradiction" && !known.has(id)).map(([id]) => id),
    authorRight: `${judged.filter((entry) => rowOf.get(entry.id).author === entry.author).length} of ${judged.length}`,
    topics: { proposed: result.topics?.topics.length ?? 0, inTheKey: new Set(library.entries.map((entry) => entry.topic)).size, precision: together ? +(both / together).toFixed(2) : null, recall: +(both / belong).toFixed(2) },
    wrong: [...real.filter((pair) => pair.found !== "contradiction"), ...alike.filter((pair) => pair.found === "contradiction")],
  };
}

if (import.meta.main) {
  const [library, result] = process.argv.slice(2).map((file) => JSON.parse(readFileSync(file, "utf8")));
  console.log(JSON.stringify(score(library, result), null, 2));
}
