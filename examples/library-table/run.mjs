// Reads a whole library entry by entry into one table, then answers two questions from it: which statements contradict
// each other, and what topics the entries fall into. Without --run it only counts and estimates.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { openLibrary } from "./mirabase.mjs";
import { openModel } from "./model.mjs";
import { findContradictions, proposeTopics } from "./questions.mjs";
import { estimate, estimateText, gaps, nextStep, report } from "./report.mjs";
import { buildTable, readTexts } from "./table.mjs";
import { oneLine } from "./text.mjs";

const QUESTIONS = ["contradictions", "topics"];
const USAGE = `node examples/library-table/run.mjs [options]

  --space <id>         the Space to read: an id, "default" or "ext:<your id>" (default: default)
  --questions <list>   contradictions,topics (default: both)
  --price-in <usd>     price of your model per million input tokens
  --price-out <usd>    price of your model per million output tokens
  --questions-price-in <usd>, --questions-price-out <usd>
                       the same for the model in LLM_QUESTIONS_MODEL
  --run                call the model; without it nothing is sent to one
  --max-calls <n>      required with --run: the most model calls this run may make
  --max-cost <usd>     the most this run may cost; needs both prices
  --max-output <n>     the most tokens of one answer, thinking included (default: 16000); that much is set aside
                       under --max-cost before each call
  --language <name>    language of the reasons and topic names, for example Chinese
  --jobs <n>           requests at the same time (default: 4)
  --out <directory>    where the table and the report go (default: a folder for the Space in .cache/library-table)

Mirabase: MIRABASE_API_URL, MIRABASE_API_KEY (a read-only key is enough).
Model, any OpenAI-compatible API: LLM_BASE_URL, LLM_MODEL, LLM_API_KEY.
LLM_QUESTIONS_MODEL: another model of the same API for everything after the table (default: LLM_MODEL).`;

/** A folder name for a Space. Ids that differ only in other characters get different ones. */
function folderOf(space) {
  const name = space.replace(/[^\w-]+/gu, "_");
  return name === space ? name : `${name}-${createHash("sha256").update(space).digest("hex").slice(0, 8)}`;
}

export function options(argv) {
  const { values } = parseArgs({ args: argv, options: {
    space: { type: "string", default: "default" }, questions: { type: "string", default: QUESTIONS.join(",") },
    "price-in": { type: "string" }, "price-out": { type: "string" },
    "questions-price-in": { type: "string" }, "questions-price-out": { type: "string" }, run: { type: "boolean", default: false },
    "max-calls": { type: "string" }, "max-cost": { type: "string" }, "max-output": { type: "string" }, language: { type: "string" },
    jobs: { type: "string", default: "4" }, out: { type: "string" }, help: { type: "boolean", default: false },
  } });
  const number = (name, whole) => {
    if (values[name] === undefined) return undefined;
    const value = Number(values[name]);
    if (values[name].trim() === "" || !Number.isFinite(value) || value < 0 || (whole && (!Number.isInteger(value) || value < 1))) throw new Error(`--${name} is not a valid number`);
    return value;
  };
  const questions = values.questions.split(",").map((name) => name.trim());
  if (questions.some((name) => !QUESTIONS.includes(name))) throw new Error(`--questions takes ${QUESTIONS.join(" and ")}`);
  const pricesOf = (prefix) => {
    const input = number(`${prefix}price-in`);
    const output = number(`${prefix}price-out`);
    if ((input === undefined) !== (output === undefined)) throw new Error(`give both --${prefix}price-in and --${prefix}price-out`);
    return input === undefined ? undefined : { input, output };
  };
  const prices = pricesOf("");
  const questionsPrices = pricesOf("questions-");
  if (questionsPrices && !prices) throw new Error("--questions-price-in and --questions-price-out need --price-in and --price-out");
  const result = {
    help: values.help, space: values.space, questions, run: values.run, language: values.language, jobs: number("jobs", true),
    prices, questionsPrices, maxCalls: number("max-calls", true), maxCost: number("max-cost"), maxOutput: number("max-output", true),
    out: values.out ?? join(".cache", "library-table", folderOf(values.space)),
  };
  if (result.run && result.maxCalls === undefined) throw new Error("--run needs --max-calls; run without --run first to see how many calls it takes");
  if (result.maxCost !== undefined && !result.prices) throw new Error("--max-cost needs --price-in and --price-out");
  return result;
}

/** The value of a variable that goes into a header. The value itself is never shown. */
function secret(env, name) {
  if (/[^\x21-\x7e]/u.test(env[name] ?? "")) throw new Error(`${name} holds a space, a line break or another character that a key cannot have`);
  return env[name];
}

/** Replaces a file at once, so that a run that is killed leaves the old one whole. */
function save(file, text) {
  const next = `${file}.${process.pid}.tmp`;
  writeFileSync(next, text, { mode: 0o600 });
  renameSync(next, file);
}

function hasAnswers(file) {
  if (!existsSync(file)) return false;
  try {
    return JSON.parse(readFileSync(file, "utf8")).answered === true;
  } catch {
    return false;
  }
}

async function onlyEstimate({ library, questions, prices, questionsPrices, jobs, print }) {
  const entries = await library.list();
  const { texts, unread, stopped } = await readTexts(library, entries, jobs);
  if (stopped) throw new Error(stopped);
  const read = entries.filter((entry) => texts.has(entry.id)).map((entry) => ({ entry, text: texts.get(entry.id) }));
  const estimated = estimate(read, questions);
  print(estimateText({ listed: entries.length, unread, dated: entries.filter((entry) => entry.occurred_at).length, count: read.length, estimated, prices, questionsPrices }));
  return { estimated, missing: [] };
}

export async function main(argv, env = process.env, print = console.log) {
  const chosen = options(argv);
  if (chosen.help) return print(USAGE);
  const { space, questions, prices, questionsPrices, jobs, language, out, maxCalls, maxCost, maxOutput } = chosen;
  const key = secret(env, "MIRABASE_API_KEY");
  if (!env.MIRABASE_API_URL || !key) throw new Error("set MIRABASE_API_URL and MIRABASE_API_KEY");
  const second = env.LLM_QUESTIONS_MODEL;
  if (second && prices && !questionsPrices) throw new Error("LLM_QUESTIONS_MODEL is set: give its prices with --questions-price-in and --questions-price-out");
  const library = openLibrary({ url: env.MIRABASE_API_URL, key, space });
  if (!chosen.run) return onlyEstimate({ library, questions, prices, questionsPrices, jobs, print });

  if (!env.LLM_BASE_URL || !env.LLM_MODEL) throw new Error("set LLM_BASE_URL and LLM_MODEL (and LLM_API_KEY if the model needs a key)");
  if (questionsPrices && !second) throw new Error("set LLM_QUESTIONS_MODEL, or leave out --questions-price-in and --questions-price-out");
  const modelKey = secret(env, "LLM_API_KEY");
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const model = openModel({ baseUrl: env.LLM_BASE_URL, key: modelKey, model: env.LLM_MODEL, file: join(out, "answers.jsonl"), maxCalls, maxCost, maxOutput, prices });
  const spent = () => (model.used.calls === 0 ? "" : ` (${model.used.calls} model calls${prices ? `, about $${model.cost().toFixed(4)}` : ""})`);
  const table = await buildTable({ library, model, jobs });
  // A report of nothing would only replace an earlier one.
  if (table.rows.length === 0) throw new Error(`nothing was read: ${table.stopped ?? table.unread[0]?.reason ?? "the Space has no entries"}${spent()}`);
  print(`Read ${table.rows.length} of ${table.listed} entries.`);

  // A question asked of half a table would be paid for again when the table is complete.
  const shared = { rows: table.rows, texts: table.texts, model: second ? model.also({ model: second, prices: questionsPrices }) : model, jobs, language, note: print };
  const contradictions = questions.includes("contradictions") && !table.stopped ? await findContradictions(shared) : undefined;
  const topics = questions.includes("topics") && !table.stopped && !contradictions?.coverage.stopped ? await proposeTopics(shared) : undefined;
  const missing = gaps({ table, contradictions, topics, questions, usage: model.used });
  const answers = { contradictions, topics };
  const answered = questions.every((name) => answers[name] && !answers[name].coverage.stopped);

  const unread = table.unread.map(({ entry, reason, again }) => ({ id: entry.id, title: entry.title, path: entry.file?.path ?? null, reason, again }));
  const result = { space, model: env.LLM_MODEL, questionsModel: second || env.LLM_MODEL, listed: table.listed, answered, missing, rows: table.rows, unread, contradictions, topics, usage: model.used, cost: model.cost() };
  // A run that stopped early does not replace the answers of an earlier one: it goes beside them.
  const beside = !answered && hasAnswers(join(out, "result.json")) ? ".partial" : "";
  save(join(out, `result${beside}.json`), `${JSON.stringify(result, null, 2)}\n`);
  save(join(out, `report${beside}.md`), report({ space, table, contradictions, topics, missing, usage: model.used, cost: model.cost() }));
  print(`${model.used.calls} model calls${prices ? `, about $${model.cost().toFixed(4)}` : ""}.`);
  if (missing.length > 0) print(`Not complete. ${nextStep(missing, model.used)}\n${missing.map((gap) => `  ${oneLine(gap)}`).join("\n")}`);
  if (answered) for (const name of ["result.partial.json", "report.partial.md"]) rmSync(join(out, name), { force: true });
  print(`Report: ${join(out, `report${beside}.md`)}${beside && ". The earlier report.md with answers is still there."}`);
  return result;
}

if (import.meta.main) {
  try {
    const result = await main(process.argv.slice(2));
    if (result?.missing.length > 0) process.exitCode = 1;
  } catch (error) {
    console.error(oneLine(error.message));
    process.exitCode = 1;
  }
}
