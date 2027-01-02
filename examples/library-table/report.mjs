// The estimate before a run, and the report after it. The report says first what was read and what was not.
import { costOf, countTokens } from "./model.mjs";
import { EXTRACT, extractPrompts } from "./table.mjs";
import { CHECK, FIND, GROUP, PLACE, TOPICS } from "./questions.mjs";
import { oneLine } from "./text.mjs";

const n = (value) => Math.round(value).toLocaleString("en-US");
const usd = (value) => `$${value.toFixed(value < 0.1 ? 4 : 2)}`;
const escaped = (text) => oneLine(text).replace(/[\\`*_[\]<>|#~&!]/gu, "\\$&").replace(/^([-+]|\d+(?=[.)]))/u, (mark) => (/\d/u.test(mark) ? `${mark}\\` : `\\${mark}`));

/** Tokens a model may spend on thinking before each answer. Only the high end counts them. */
const THINKING = 1500;

/** What a run will take. The first step is counted from the texts; the later ones depend on what the texts say. */
export function estimate(texts, questions) {
  const prompts = texts.flatMap(({ entry, text }) => extractPrompts(entry, text));
  const pieces = prompts.length;
  const reading = prompts.reduce((sum, { user }) => sum + countTokens(EXTRACT + user), 0);
  const count = texts.length;
  const range = (high) => {
    const steps = [{ step: "fill the table", calls: pieces, input: reading, output: pieces * (high ? 900 : 350) }];
    if (questions.includes("contradictions")) {
      const statements = pieces * (high ? 8 : 3);
      const groupings = Math.ceil(statements / 150);
      const lists = Math.ceil(statements * (high ? 0.4 : 0.1));
      const pairs = Math.ceil(statements * (high ? 0.5 : 0.05));
      steps.push(
        { step: "group the statements", calls: groupings, input: groupings * countTokens(GROUP) + statements * 60, output: statements * 12 },
        { step: "look for pairs", calls: lists, input: lists * (countTokens(FIND) + 1300), output: lists * 40 },
        { step: "check each pair", calls: pairs, input: pairs * (countTokens(CHECK) + (high ? 2600 : 700)), output: pairs * 90 },
      );
    }
    if (questions.includes("topics")) {
      const batches = Math.ceil(count / 60);
      steps.push({ step: "propose topics", calls: 1 + batches, input: countTokens(TOPICS) + count * 12 + batches * (countTokens(PLACE) + 600) + count * 70, output: 900 + count * 6 });
    }
    // The upper end has room for thinking and for one answer in ten that is asked for again.
    return high ? steps.map(({ step, calls, input, output }) => ({ step, calls: Math.ceil(calls * 1.1), input: input * 1.1, output: (output + calls * THINKING) * 1.1 })) : steps;
  };
  const total = (steps) => steps.reduce((sum, item) => ({ calls: sum.calls + item.calls, input: sum.input + item.input, output: sum.output + item.output }), { calls: 0, input: 0, output: 0 });
  const low = range(false);
  const high = range(true);
  return { pieces, low, high, lowTotal: total(low), highTotal: total(high) };
}

export function estimateText({ listed, unread, dated, count, estimated, prices, questionsPrices = prices }) {
  const { low, high, lowTotal, highTotal } = estimated;
  const between = (a, b) => (Math.round(a) === Math.round(b) ? n(a) : `${n(a)} to ${n(b)}`);
  const lines = [
    `${n(listed)} entries, ${n(count)} with text to read, ${n(unread.length)} not read.`,
    ...(unread.length > 0 ? [...unreadLines(unread, oneLine), "What was not read is not in this estimate."] : []),
    `${n(dated)} of ${n(listed)} have a date of their own (occurred_at). The others would go by a date in their text, or have none.`,
    "",
    "No model was called. A full run would take about:",
    ...low.map((item, at) => `  ${item.step.padEnd(22)}${between(item.calls, high[at].calls)} calls`),
    `  ${"in all".padEnd(22)}${between(lowTotal.calls, highTotal.calls)} calls, ${between(lowTotal.input, highTotal.input)} input and ${between(lowTotal.output, highTotal.output)} output tokens`,
  ];
  // The first step fills the table; the others belong to the questions.
  const cost = (steps) => usd(steps.reduce((sum, item, at) => sum + costOf(item, at === 0 ? prices : questionsPrices), 0));
  const at = ({ input, output }) => `$${input} and $${output}`;
  if (prices) lines.push(`  ${"cost".padEnd(22)}${cost(low)} to ${cost(high)} at ${questionsPrices === prices ? at(prices) : `${at(prices)} for the table, ${at(questionsPrices)} for the questions,`} per million input and output tokens`);
  else lines.push("  For a cost, give the prices of your model: --price-in and --price-out, in dollars per million tokens.");
  lines.push("", `This is an estimate. The upper end counts ${n(THINKING)} tokens of thinking for every call.`,
    "Many statements about the same thing can take more calls. A run that reaches a limit can be continued.", `To start: add --run --max-calls ${highTotal.calls}`);
  return lines.join("\n");
}

/** Titles are not unique, so an Entry without a path or an address also shows its id. */
const nameOf = ({ path, url, title, id }, clean = escaped) => clean(path ?? url ?? `${oneLine(title) || "untitled"} (${id})`);
/** Statements of the same two entries are one item: the first in full, the others without their reason. */
const byEntries = (pairs) => [...Map.groupBy(pairs, (pair) => pair.sides.map((side) => side.entry).sort().join(" ")).values()];
const itemText = ([first, ...others], at) => [
  `### ${at + 1}. ${escaped(first.sides[0].issue)}`, "",
  ...first.sides.flatMap(({ entry, author, date, quote, ...side }) => [
    `- ${nameOf({ ...side, id: entry })}, ${{ you: "yours", saved: "saved", unclear: "author unclear" }[author]}, ${date ?? "no date"}`, `  > ${escaped(quote)}`,
  ]), "", escaped(first.reason), "",
  ...(others.length > 0 ? ["Also between these two:", "", ...others.flatMap(({ sides }) => [
    `- ${escaped(sides[0].issue)}`, ...sides.map(({ entry, quote, ...side }) => `  - ${nameOf({ ...side, id: entry })}: ${escaped(quote)}`),
  ]), ""] : []),
];

/** What keeps the run from being complete, one sentence each. Nothing here means that another run finds no more to do. */
export function gaps({ table, contradictions, topics, questions, usage }) {
  const again = table.unread.filter((item) => item.again).length;
  const answers = { contradictions, topics };
  const failed = Object.values(answers).flatMap((answer) => Object.entries(answer?.coverage.failed ?? {})).filter(([, count]) => count > 0);
  const stopped = table.stopped ?? contradictions?.coverage.stopped ?? topics?.coverage.stopped;
  return [
    ...(stopped ? [`The run stopped early: ${stopped}`] : []),
    ...questions.filter((name) => !answers[name]).map((name) => `Not started: ${name}`),
    ...(again > 0 ? [`Entries that another run may still read: ${n(again)}`] : []),
    ...failed.map(([name, count]) => `Failed calls while ${name}: ${n(count)}`),
    ...(usage.cut > 0 ? [`Answers longer than ${n(usage.cutAt)} tokens: ${n(usage.cut)}. To ask for them again, give a --max-output above ${n(usage.cutAt)}`] : []),
  ];
}

/** What to do about the gaps. The same command does not help when only cut answers are left. */
export const nextStep = (missing, usage) => (usage.cut > 0 && missing.length === 1 ? "Run it again with a higher --max-output." : "Run the same command again to go on.");

const SHOWN = 5;

function unreadLines(unread, clean, where = "") {
  return [...Map.groupBy(unread, (item) => item.reason)].map(([reason, items]) => {
    const names = items.slice(0, SHOWN).map(({ entry }) => nameOf({ ...entry, path: entry.file?.path }, clean));
    return `- ${n(items.length)}: ${clean(reason)}: ${names.join(", ")}${items.length > SHOWN ? ` and ${n(items.length - SHOWN)} more${where}` : ""}`;
  });
}

function coverageText({ table, missing, usage }) {
  const { rows, unread, listed } = table;
  const by = (author) => n(rows.filter((row) => row.author === author).length);
  const dates = (from) => n(rows.filter((row) => row.dateFrom === from).length);
  const sum = (count) => n(rows.reduce((total, row) => total + count(row), 0));
  const lines = [`**Read ${n(rows.length)} of ${n(listed)} entries.**`, ""];
  if (missing.length > 0) lines.push(`This report is not complete. ${nextStep(missing, usage)} Finished answers are not asked for again.`, "", ...missing.map((gap) => `- ${escaped(gap)}`), "");
  if (unread.length > 0) lines.push("Not read:", "", ...unreadLines(unread, escaped, ", all in result.json"), "");
  return [
    ...lines,
    `- Written by you: ${by("you")}. Saved by you: ${by("saved")}. Not clear: ${by("unclear")}. The model judges this from the text, except for pages fetched from the web.`,
    `- Dates: ${dates("occurred_at")} have their own, ${dates("text")} have one in the text, ${dates(null)} have none.`,
    `- Statements in the table: ${sum((row) => row.statements.length)}. Dropped: ${sum((row) => row.notInText)} because the quote is not in the text, ${sum((row) => row.incomplete)} because a field was missing. ${n(rows.filter((row) => row.more).length)} entries may say more than the table holds.`, "",
  ];
}

function contradictionText({ pairs, coverage }) {
  const of = (verdict) => pairs.filter((pair) => pair.verdict === verdict);
  return [
    "## Statements that contradict each other", "",
    `Grouped ${n(coverage.grouped)} of ${n(coverage.statements)} statements and checked ${n(coverage.checked)} of ${n(coverage.candidates)} possible pairs: ${n(of("contradiction").length)} contradictions between ${n(byEntries(of("contradiction")).length)} pairs of entries, ${n(of("changed").length)} where a text says that it changed, ${n(of("compatible").length)} that fit together.`, "",
    ...byEntries(of("contradiction")).flatMap(itemText),
    ...(of("changed").length > 0 ? ["## Positions that changed", "", ...byEntries(of("changed")).flatMap(itemText)] : []),
  ];
}

function topicText({ topics, noTopicFits, notPlaced, coverage }, rows) {
  const row = new Map(rows.map((item) => [item.id, item]));
  const folderOf = ({ path }) => (path ? path.replace(/[^/]*$/u, "") : "no folder");
  const list = (ids) => ids.map((id) => `- ${nameOf(row.get(id))}`);
  const lines = ["## A topic structure", "", `Placed ${n(coverage.placed)} of ${n(coverage.entries)} entries. This is a proposal: nothing was moved.`, ""];
  if (coverage.tagsShown < coverage.tags) lines.push(`The topics were planned from the ${n(coverage.tagsShown)} most frequent of ${n(coverage.tags)} subjects.`, "");
  for (const [section, members] of Map.groupBy(topics, (topic) => topic.section)) {
    lines.push(`### ${escaped(section || "Topics")}`, "");
    for (const { name, covers, entries } of members) {
      const folders = new Set(entries.map((id) => folderOf(row.get(id))));
      lines.push(`**${escaped(name)}** (entries: ${n(entries.length)}, folders now: ${n(folders.size)}). ${escaped(covers)}`, "", ...list(entries), "");
    }
  }
  if (noTopicFits.length > 0) lines.push("### No topic fits", "", ...list(noTopicFits), "");
  if (notPlaced.length > 0) lines.push("### Not placed", "", "These have no place yet: the model was not asked, or gave no usable answer.", "", ...list(notPlaced), "");
  return lines;
}

/** Markdown with the coverage first. */
export function report({ space, table, contradictions, topics, missing, usage, cost }) {
  const uncounted = usage.uncounted > 0 ? ` Calls without a token count, counted at the most they can take: ${n(usage.uncounted)}.` : "";
  return [
    `# What ${escaped(space)} says`, "",
    ...coverageText({ table, missing, usage }),
    ...(contradictions ? contradictionText(contradictions) : []),
    ...(topics ? topicText(topics, table.rows) : []),
    "---", "",
    `Model calls in this run: ${n(usage.calls)}. Answers used again: ${n(usage.reused)}. ${n(usage.input)} input and ${n(usage.output)} output tokens${cost === undefined ? "" : `, ${usd(cost)}`}.${uncounted}`, "",
  ].join("\n");
}
