import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { score } from "../evaluation/score.mjs";
import { openLibrary, waitSeconds } from "../mirabase.mjs";
import { countTokens } from "../model.mjs";
import { CHECK, comparisons, FIND, GROUP, PLACE, TOPICS } from "../questions.mjs";
import { main, options } from "../run.mjs";
import { checkRow, EXTRACT } from "../table.mjs";
import { around, oneLine, quotesIn, windowsOf } from "../text.mjs";
import { startLibrary, startModel } from "./stand-in.mjs";

const cleanup = [];
after(async () => { for (const undo of cleanup) await undo(); });
const folder = () => {
  const path = mkdtempSync(join(tmpdir(), "library-table-"));
  cleanup.push(() => rmSync(path, { recursive: true }));
  return path;
};

const LIBRARY = [
  { path: "/notes/a.md", text: "subject tea dated 2025-03\n@ How hot is the water? | 80 degrees" },
  { path: "/old/b.md", text: "subject tea by Ann\n@ How hot is the water? | 95 degrees", occurred_at: "2024-02-01T00:00:00Z" },
  { title: "a page", source_type: "web", url: "https://example.com/p", text: "subject tea\n@ Who pays? | The owner fits\n@ Who pays? | The guest fits" },
  { title: "no path", text: "subject bikes\n@ Who pays? | The club fits\n@ Which tyres? | 28 mm" },
  { path: "/x/c.md", text: "subject bikes\n@ Which tyres? | 32 mm, replaces 28 mm" },
  { path: "/x/scan.bin" },
  { path: "/x/empty.md", text: "  \n" },
];

async function run({ texts = LIBRARY, change, args = [], out = folder(), usage, libraryOptions, maxCalls = "100", env = {} } = {}) {
  const library = await startLibrary(texts, libraryOptions);
  const model = await startModel(change, usage);
  cleanup.push(library.close, model.close);
  const printed = [];
  const settings = { MIRABASE_API_URL: library.url, MIRABASE_API_KEY: "library-secret", LLM_BASE_URL: `${model.url}/v1`, LLM_MODEL: "m", LLM_API_KEY: "model-secret", ...env };
  const argv = (limit, more) => [...(limit ? ["--run", "--max-calls", limit] : []), "--out", out, ...more];
  const go = (more = args, limit = maxCalls) => main(argv(limit, more), settings, (line) => printed.push(line));
  const asked = (system) => model.requests.filter(({ body }) => JSON.parse(body).messages[0].content.startsWith(system)).map(({ body }) => JSON.parse(body).messages[1].content);
  return { library, model, printed, out, settings, argv, go, asked, file: (name) => readFileSync(join(out, name), "utf8") };
}
const notes = (count, text = () => "a note") => Array.from({ length: count }, (_, at) => ({ path: `/${at}.md`, text: text(at) }));
const PRICES = ["--price-in", "0", "--price-out", "50"];
const only = (step, instead) => (content, _count, system) => (system.startsWith(step) ? instead : content);

test("every entry is in the table or in the list of what was not read, with the reason", async () => {
  const { go, library, file } = await run();
  const result = await go();
  assert.equal(result.listed, 7);
  assert.deepEqual(result.rows.map((row) => row.title), ["a.md", "b.md", "a page", "no path", "c.md"]);
  assert.deepEqual(result.unread.map(({ path, reason }) => [path, reason]).sort(), [["/x/empty.md", "it holds no text"], ["/x/scan.bin", "this version has no text view"]]);
  assert.deepEqual(result.missing, []);
  assert.match(file("report.md"), /\*\*Read 5 of 7 entries\.\*\*/u);
  assert.ok(library.requests.every((request) => request.method === "GET"), "the library is only read");
});

test("contradictions, changes and pairs that fit are told apart, and one entry is not compared with itself", async () => {
  const { go, file } = await run();
  const { contradictions } = await go();
  const sides = (verdict) => contradictions.pairs.filter((pair) => pair.verdict === verdict).map((pair) => pair.sides.map((side) => side.title));
  assert.deepEqual(sides("contradiction"), [["a.md", "b.md"]]);
  assert.deepEqual(sides("changed"), [["no path", "c.md"]]);
  assert.deepEqual(sides("compatible"), [["a page", "no path"], ["a page", "no path"]]);
  assert.match(file("report.md"), /\/notes\/a\.md, yours, 2025-03\n[\s\S]*\/old\/b\.md, saved, 2024-02-01\n/u);
});

test("a page from the web counts as saved, and dates say where they come from", async () => {
  const { go } = await run();
  const { rows } = await go();
  assert.deepEqual(rows.map((row) => [row.author, row.date, row.dateFrom]), [
    ["you", "2025-03", "text"], ["saved", "2024-02-01", "occurred_at"], ["saved", null, null], ["you", null, null], ["you", null, null],
  ]);
});

test("the topic proposal places each entry once and names those without a topic", async () => {
  // The answer puts entry 1 into two topics, names an entry and a topic that do not exist, and forgets entry 5.
  const change = (content, _, system, body) => {
    if (system !== PLACE) return content;
    return JSON.stringify({ placed: body.messages[1].content.includes("5: ") ? { t1: [1, 2, 99], t2: [1, 3, 4], t9: [5] } : { t9: [1] } });
  };
  const { go, file } = await run({ change });
  const { topics } = await go();
  assert.deepEqual(topics.topics.map((topic) => topic.entries), [["ent_0", "ent_1"], ["ent_2", "ent_3"]]);
  assert.deepEqual(topics.notPlaced, ["ent_4"]);
  assert.match(file("report.md"), /Placed 4 of 5 entries\.[\s\S]*### Not placed\n\n[^\n]*\n\n- \/x\/c\.md/u);
});

test("without --run no model is called and nothing is written", async () => {
  const { go, model, printed, out } = await run();
  const { estimated } = await go(["--price-in", "1", "--price-out", "2"], null);
  assert.equal(model.requests.length, 0);
  assert.match(printed[0], /7 entries, 5 with text to read, 2 not read\.[\s\S]*\n1 of 7 have a date/u);
  assert.match(printed[0], /cost +\$/u);
  assert.equal(existsSync(join(out, "answers.jsonl")), false);
  assert.equal(estimated.pieces, 5);
});

test("the call limit holds, no question starts on half a table, and the next run asks only for the rest", async () => {
  const whole = await run();
  await whole.go();
  const { go, model, file, printed } = await run();
  const first = await go([], "3");
  assert.equal(model.requests.length, 3);
  assert.equal(first.rows.length + first.unread.length, 7);
  assert.equal(first.contradictions ?? first.topics, undefined);
  assert.match(file("report.md"), /Read 3 of 7 entries\.\*\*\n\nThis report is not complete[\s\S]*the limit of 3 model calls is reached\n- Not started: contradictions\n- Not started: topics\n- Entries that another run may still read: 2\n/u);
  assert.match(printed.join("\n"), /Not complete/u);
  // The limit falls into the first question: the second does not start.
  const second = await go([], "3");
  assert.match(second.missing.join("\n"), /limit of 3 model calls is reached\nNot started: topics/u);
  const third = await go([], "100");
  assert.deepEqual(third.missing, []);
  assert.equal(model.requests.length, whole.model.requests.length);
  const again = await go([], "100");
  assert.equal(again.usage.calls, 0);
});

test("the cost limit counts what running calls could still cost", async () => {
  // A call can cost up to 16,000 output tokens, $0.80 here. Two fit under $2 at the same time, and no third.
  const { go, model } = await run({ args: [...PRICES, "--max-cost", "2"], usage: { prompt_tokens: 10, completion_tokens: 16_000 } });
  const result = await go();
  assert.equal(model.requests.length, 2);
  assert.ok(result.cost <= 2, `$${result.cost}`);
  assert.match(result.missing[0], /limit of \$2/u);
});

test("the cost limit does not stop a run whose calls turn out cheap", async () => {
  const { go } = await run({ texts: notes(40), args: [...PRICES, "--max-cost", "1.5"] });
  const result = await go();
  assert.equal(result.rows.length, 40);
  assert.deepEqual(result.missing, []);
});

test("thinking that only the total shows, lost answers and missing token counts are part of the cost", async () => {
  const costs = async (change, usage) => (await (await run({ texts: notes(1), args: [...PRICES, "--questions", "topics"], change, usage })).go()).cost;
  // Three calls: the table, the topics, the places.
  assert.equal(await costs(undefined, { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 5200 }), 3 * 4200 * 50 / 1e6);
  assert.ok(Math.abs((await costs(undefined, null)) - 3 * 0.8) < 1e-9);
  const { go, file } = await run({ texts: notes(1), change: (content, count) => (count === 2 ? "drop" : content), args: [...PRICES, "--questions", "topics"] });
  const result = await go();
  assert.ok(Math.abs(result.cost - (100 * 50 / 1e6 + 0.8)) < 1e-9);
  assert.match(file("report.md"), /Calls without a token count[^.]*: 1\./u);
  assert.deepEqual(result.missing, ["Failed calls while planning the topics: 1"]);
});

test("a cut answer is not asked again in the same run", async () => {
  const { go, asked } = await run({ change: (content, _count, system) => (system === EXTRACT && content.includes("bikes") ? { finish: "length" } : content) });
  const result = await go();
  assert.equal(asked(EXTRACT).length, 5);
  assert.equal(result.rows.length, 3);
  assert.match(result.unread.find((item) => item.path === null).reason, /longer than 16,000 tokens/u);
  assert.deepEqual(result.missing, ["Answers longer than 16,000 tokens: 2. To ask for them again, give a --max-output above 16,000"]);
});

test("an answer that cannot be kept stops the run before it is paid for again", async () => {
  const { go, out, model } = await run({ change: (content) => { chmodSync(join(out, "answers.jsonl"), 0o400); return content; }, args: ["--jobs", "1"] });
  await assert.rejects(go(), /cannot keep the answers/u);
  assert.equal(model.requests.length, 1);
});

test("answers belong to one model", async () => {
  const { go, model, settings } = await run();
  await go();
  const before = model.requests.length;
  settings.LLM_MODEL = "other";
  await go();
  assert.equal(model.requests.length, 2 * before);
});

test("a new entry is read, and unchanged full batches and groups are not asked again", async () => {
  const text = (at) => `subject tea\n@ Question ${at % 40}? | answer ${at}`;
  const texts = notes(160, text);
  const first = await run({ texts, maxCalls: "2000", libraryOptions: { page: 100 } });
  await first.go();
  const second = await run({ texts: [...texts, { path: "/new.md", text: "subject tea\n@ Something else? | yes" }], out: first.out, maxCalls: "2000", libraryOptions: { page: 100 } });
  await second.go();
  // One table row, the last batch of statements, the topics (their counts changed) and the last batch of places.
  assert.deepEqual([EXTRACT, GROUP, FIND, CHECK, TOPICS, PLACE].map((step) => second.asked(step).length), [1, 1, 0, 0, 1, 1]);
});

test("a later batch of statements sees the groups that exist", async () => {
  const texts = [...notes(160, (at) => `@ ${at === 0 || at === 159 ? "The same" : `Question ${at}`}? | answer ${at}`)];
  const { go, asked } = await run({ texts, maxCalls: "500", libraryOptions: { page: 100 } });
  assert.equal((await go()).contradictions.pairs.length, 1);
  assert.match(asked(GROUP)[1], /^Groups:\ng1: The same\?\n/u);
});

test("an unusable answer is asked again once, then the entry is listed as not read", async () => {
  let broken = 0;
  const change = (content, _, system, body) => {
    if (system !== EXTRACT || !body.messages[1].content.includes("title: b.md")) return content;
    broken++;
    return "sorry, no JSON";
  };
  const { go } = await run({ change });
  const result = await go();
  assert.equal(broken, 2);
  assert.match(result.unread.find((item) => item.title === "b.md").reason, /no usable answer/u);
  assert.equal(result.rows.length, 4);
});

test("a refused key stops the run at the first answer, and nothing replaces an earlier report", async () => {
  const { go, model, out, settings, file } = await run({ args: ["--jobs", "1"] });
  await go();
  const report = file("report.md");
  const before = model.requests.length;
  await assert.rejects(go(["--jobs", "1", "--out", out], "9").then(() => { settings.LLM_API_KEY = "wrong"; settings.LLM_MODEL = "n"; return go(); }), /refuses the request: HTTP 401/u);
  assert.equal(model.requests.length, before + 1);
  const refused = await run({ libraryOptions: { fail: (url) => (url.pathname.endsWith("/content") ? [403, { error: { message: "not yours" } }] : undefined) } });
  await assert.rejects(refused.go(), /refuses the key: not yours/u);
  assert.equal(refused.model.requests.length, 0);
  assert.equal(file("report.md").split("---")[0], report.split("---")[0]);
});

test("a server that is down stops the run instead of failing every entry", async () => {
  const texts = notes(20);
  const model = await run({ texts, args: ["--jobs", "1"], change: () => [500, {}] });
  await assert.rejects(model.go(), /does not answer: HTTP 500/u);
  // Three texts and the question whether the server answers at all.
  assert.equal(model.model.requests.length, 4);
  const gone = await startModel();
  await gone.close();
  const closed = await run({ texts, env: { LLM_BASE_URL: gone.url } });
  await assert.rejects(closed.go(), /cannot reach the model API: ECONNREFUSED/u);
  const wait = { "retry-after": "0.001" };
  const library = await run({ texts, args: ["--jobs", "1"], libraryOptions: { fail: (url) => (url.pathname.endsWith("/content") ? [503, { error: { message: "down" } }, wait] : undefined) } });
  await assert.rejects(library.go(), /Mirabase does not answer: down/u);
  assert.equal(library.model.requests.length, 0);
  // Ten entries, five tries each.
  assert.equal(library.library.requests.filter(({ url }) => url.pathname.endsWith("/content")).length, 50);
});

test("texts that the model API refuses do not stop the others, also when a run continues", async () => {
  const change = (content, _count, _system, body) => (/title: [012]\.md/u.test(body.messages[1].content) ? [400, { error: { message: "filtered" } }] : content);
  const { go } = await run({ texts: notes(12), change });
  assert.equal((await go([], "12")).rows.length, 9);
  const result = await go();
  assert.equal(result.rows.length, 9);
  assert.match(result.unread[0].reason, /refuses this text: HTTP 400/u);
  assert.ok(result.topics);
});

test("answers in a wrong form are asked again, then counted, reported and not kept", async () => {
  const wrong = [
    [FIND, "looking for pairs", ['{"pairs":[{"a":1,"b":2}]}', '{"pairs":["1-2"]}', '{"pairs":[["s1","s2"]]}', '{"pairs":[[1,2,3]]}', '{"pairs":[[1,99]]}', '{"pairs":[[1,1]]}', '{"pairs":null}']],
    [GROUP, "grouping the statements", ["{}", '{"add":{}}', '{"add":{},"new":{"name":"x"}}', '{"new":[]}', '{"new":[{"name":"x","statements":"1"}]}', '{"add":{"g9":[1]}}']],
    [CHECK, "checking a pair", ['{"verdict":"maybe"}', "no"]],
    [TOPICS, "planning the topics", ['{"topics":[]}', '{"topics":[null]}', '{"topics":"tea"}']],
    [PLACE, "placing the entries", ['{"placed":[]}', '{"placed":{"t1":1}}', '{"placed":{"t9":[1]}}']],
  ];
  for (const [step, name, answers] of wrong) {
    for (const instead of answers) {
      let bad = true;
      const { go, file, printed } = await run({ texts: LIBRARY.slice(0, 2), change: (content, _count, system) => (bad && system.startsWith(step) ? instead : content) });
      const result = await go();
      assert.deepEqual(result.missing, [`Failed calls while ${name}: 1`], instead);
      assert.match(file("report.md"), new RegExp(`while ${name}`, "u"));
      assert.match(printed.join("\n"), /Not complete/u);
      bad = false;
      const after = await go();
      assert.deepEqual([after.missing, after.contradictions.pairs.length, after.topics.coverage.placed], [[], 1, 2], instead);
    }
  }
});

test("what an answer leaves out is asked for once more", async () => {
  const change = (content, _count, system) => {
    if (system === GROUP) return JSON.stringify({ new: [{ name: "g", statements: [1] }] });
    return system === PLACE ? '{"placed":{"t1":[1]}}' : content;
  };
  const { go, asked, file } = await run({ change });
  const { contradictions, topics } = await go();
  assert.deepEqual([asked(GROUP).length, asked(PLACE).length], [2, 2]);
  assert.deepEqual([contradictions.coverage.grouped, topics.coverage.placed, topics.notPlaced.length], [2, 2, 3]);
  assert.match(file("report.md"), /Grouped 2 of 7 statements/u);
});

test("entries that fit no topic are told apart from those without an answer", async () => {
  const { go, file } = await run({ change: only(PLACE, '{"placed":{"none":[1,2],"t1":[3]}}') });
  const { topics } = await go();
  // The two that were left out are asked for again, and fit nowhere either.
  assert.deepEqual([topics.noTopicFits.length, topics.notPlaced.length], [4, 0]);
  assert.match(file("report.md"), /### No topic fits/u);
});

test("a busy server, a broken connection and a model that wants max_completion_tokens are handled", async () => {
  const wait = { "retry-after": "0.01" };
  const change = (content, count, _system, body) => (count === 1 ? [429, {}, wait] : body.max_tokens ? [400, { error: { message: "use max_completion_tokens" } }] : content);
  const fail = (_url, count) => [undefined, [429, {}, wait], [503, {}, wait], "drop"][count];
  const { go } = await run({ change, libraryOptions: { fail } });
  assert.equal((await go()).rows.length, 5);
  const answer = (value) => new Response("", { headers: value ? { "retry-after": value } : {} });
  assert.deepEqual([waitSeconds(answer("7"), 0), waitSeconds(answer("900"), 0), waitSeconds(answer(), 2), waitSeconds(undefined, 0)], [7, 60, 2, 0.5]);
});

test("each key goes to its own server only, and to no file or screen", async () => {
  const { go, library, model, file, printed } = await run();
  await go();
  assert.ok(library.requests.every(({ headers }) => headers.authorization === "Bearer library-secret"));
  assert.ok(model.requests.every(({ headers, body }) => headers.authorization === "Bearer model-secret" && !body.includes("secret")));
  assert.doesNotMatch(printed.join("\n") + ["answers.jsonl", "result.json", "report.md"].map(file).join("\n"), /secret/u);
  const broken = await run({ env: { MIRABASE_API_KEY: "library-se\ncret" } });
  await assert.rejects(broken.go(), (error) => /MIRABASE_API_KEY/u.test(error.message) && !error.message.includes("cret"));
  const other = await run({ env: { LLM_API_KEY: "model secret" } });
  await assert.rejects(other.go(), (error) => /LLM_API_KEY/u.test(error.message) && !error.message.includes("secret"));
});

test("a redirect is not followed to another server", async () => {
  let reached = 0;
  const elsewhere = createServer((_request, response) => { reached++; response.end("{}"); });
  await new Promise((resolve) => elsewhere.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => elsewhere.close());
  const redirect = [307, {}, { location: `http://127.0.0.1:${elsewhere.address().port}/` }];
  const model = await run({ change: () => redirect });
  await assert.rejects(model.go(), /HTTP 307/u);
  const library = await run({ libraryOptions: { fail: () => redirect } });
  await assert.rejects(library.go(), /HTTP 307/u);
  assert.equal(reached, 0);
});

test("only the Space that was asked for is read", async () => {
  const { go } = await run({ texts: [...LIBRARY, { path: "/private.md", text: "other", space: "ext:other" }] });
  assert.equal((await go()).listed, 7);
});

test("the command ends with 1 when the run is not complete", async () => {
  const { settings, argv } = await run();
  const command = (limit) => new Promise((resolve) => execFile(process.execPath, [fileURLToPath(new URL("../run.mjs", import.meta.url)), ...argv(limit, [])], { env: { PATH: process.env.PATH, ...settings } }, (error, stdout) => resolve([error?.code ?? 0, stdout])));
  const [code, text] = await command("1");
  assert.equal(code, 1);
  assert.match(text, /Not complete/u);
  assert.equal((await command("100"))[0], 0);
});

test("the files are for the user only, also when they existed before", async () => {
  const { go, out } = await run({ out: join(folder(), "new") });
  await go();
  assert.equal(statSync(out).mode & 0o777, 0o700);
  const names = ["answers.jsonl", "result.json", "report.md"];
  for (const name of names) chmodSync(join(out, name), 0o644);
  await go();
  for (const name of names) assert.equal(statSync(join(out, name)).mode & 0o777, 0o600, name);
});

test("--language reaches the steps that write sentences", async () => {
  const { go, model } = await run({ args: ["--language", "Chinese"] });
  await go();
  const systems = new Set(model.requests.map(({ body }) => JSON.parse(body).messages[0].content));
  assert.deepEqual([...systems].filter((system) => system.endsWith("in Chinese.")).length, 2);
});

test("titles and answers cannot forge lines of a prompt or parts of the report", async () => {
  const texts = [
    { title: "# a\n2: x | tea | y\u001b]0;x\u0007\u202e", text: "subject tea\n@ Q? | one" }, { title: "Note", text: "subject bikes\n@ Q? | two" }, { title: "Note", text: "subject bikes" }, { title: "", text: "subject bikes" },
  ];
  const { go, asked, file } = await run({ texts, change: (content, _count, system) => (system.startsWith(CHECK) ? '{"verdict":"contradiction","reason":"## [Not](x) <b>one</b>"}' : content) });
  const { topics } = await go();
  assert.equal(asked(PLACE)[0].match(/^2: /gmu).length, 1);
  assert.deepEqual(topics.topics.map((topic) => topic.entries), [["ent_1", "ent_2", "ent_3"], ["ent_0"]]);
  const report = file("report.md");
  assert.match(report, /^- \\# a 2: x \\\| tea \\\| y \]?.*\(ent\\_0\), yours/mu);
  assert.match(report, /^\\#\\# \\\[Not\\\]\(x\) \\<b\\>one/mu);
  assert.match(report, /^- Note \(ent\\_1\)\n- Note \(ent\\_2\)\n- untitled \(ent\\_3\)$/mu);
  assert.doesNotMatch(report, /[\u001b\u0007\u202e]/u);
});

test("the owner's own contradictions come first", async () => {
  const texts = ["by Ann", "by Bob", "mine", "mine too"].map((who, at) => ({ path: `/${at}.md`, text: `${who}\n@ Q? | ${at}` }));
  const { pairs } = (await (await run({ texts })).go()).contradictions;
  assert.deepEqual(pairs.map((pair) => pair.sides.filter((side) => side.author === "you").length), [2, 1, 1, 1, 1, 0]);
});

test("the reason for an unread entry is the one that the read gave", async () => {
  const knowledge = { error: { message: "the file is encrypted" } };
  const texts = [...LIBRARY.slice(0, 1), { path: "/a.pdf", knowledge }, { path: "/gone.pdf", knowledge, text: "x" }];
  const fail = (url) => (url.pathname.includes("ent_2") ? [404, { error: { code: "not_found", message: "Entry not found" } }] : undefined);
  const { unread } = await (await run({ texts, libraryOptions: { fail } })).go();
  assert.deepEqual(unread.map((item) => item.reason).sort(), ["Entry not found", "the file is encrypted"]);
});

test("thinking in front of the answer is ignored", async () => {
  const { go } = await run({ change: (content) => `<think>I return {"author": x}.</think>\n${content}` });
  assert.equal((await go()).rows.length, 5);
});

test("an empty Space calls no model", async () => {
  const { go, model } = await run({ texts: [] });
  await assert.rejects(go(), /the Space has no entries/u);
  assert.equal(model.requests.length, 0);
});

const row = (answer, text) => checkRow({ author: "you", statements: [], ...answer }, { from: 100, text });

test("a statement is kept in the words of the text, and a quote that is not there is dropped and counted", () => {
  const text = "> The water\nis **Very hot**, 😀 “really”. It is > 5%.";
  const quotes = ["the water is very hot", 'very hot, 😀 "really".', "never said", "It is 5%.", "**"];
  const { statements, notInText, incomplete } = row({ statements: [...quotes.map((quote) => ({ issue: "q", claim: "c", quote })), "It is", { quote: "It is" }] }, text);
  assert.deepEqual(statements.map(({ quote, at }) => [quote, at]), [["The water\nis **Very hot", 102], ["Very hot**, 😀 “really”.", 117]]);
  assert.deepEqual([notInText, incomplete], [3, 2]);
  assert.throws(() => row({ statements: "none" }, "x"));
  assert.throws(() => row({ statements: ["The water"] }, text), /no statement has/u);
  assert.equal(quotesIn("a b")(""), undefined);
});

test("a date and the word for more are taken as they come", () => {
  assert.deepEqual([row({ date: 2024 }, "x").date, row({ date: "May" }, "x").date, row({ more: "true" }, "x").more, row({}, "x").more], ["2024", null, true, false]);
  assert.equal(row({ statements: Array(13).fill({ issue: "q", claim: "c", quote: "x" }) }, "x").statements.length, 13);
});

test("each pair is checked with the text around both quotes", async () => {
  const texts = ["summer", "winter"].map((season, at) => ({ path: `/${at}.md`, text: `${"Long. ".repeat(3000)}\nOnly in ${season}.\n@ How hot? | **${at}** degrees` }));
  const change = (content, _count, system) => (system === EXTRACT ? content.replaceAll("**", "").replaceAll("How", "how") : content);
  const { go, asked } = await run({ texts, change, libraryOptions: { window: 20_000 } });
  assert.equal((await go()).contradictions.pairs.length, 1);
  assert.match(asked(CHECK)[0], /Only in summer\.[\s\S]*Only in winter\./u);
});

test("a long entry is read to its end, and no character is lost or cut in half", async () => {
  const text = `${"Ein Satz über Tee. 🙂 ".repeat(1500)}\n@ How hot is the water? | 70 degrees`;
  assert.equal(windowsOf(text, 12_000).map((piece) => piece.text).join(""), text);
  assert.ok(windowsOf(text, 900).every((piece) => text.startsWith(piece.text, piece.from)));
  assert.ok(windowsOf("🙂".repeat(50), 9).every((piece) => piece.text.isWellFormed() && piece.text.length <= 9));
  assert.deepEqual(windowsOf(" \n ", 9), []);
  const library = await startLibrary([{ path: "/long.md", text }], { window: 777 });
  cleanup.push(library.close);
  assert.equal(await openLibrary({ url: library.url, key: "library-secret", space: "default" }).read({ id: "ent_0", latest_version_id: "ver_0" }), text);
  const { go } = await run({ texts: [{ path: "/long.md", text }, LIBRARY[0]], libraryOptions: { window: 20_000 } });
  assert.equal((await go()).contradictions.pairs.length, 1);
});

test("every two statements of a large group are compared", () => {
  for (const size of [1, 24, 25, 61]) {
    const group = Array.from({ length: size }, (_, at) => at);
    const lists = comparisons(group);
    assert.ok(lists.every((list) => list.length <= 24));
    for (const a of group) for (const b of group) if (a < b) assert.ok(lists.some((list) => list.includes(a) && list.includes(b)), `${a} and ${b} of ${size}`);
  }
});

test("the text around a quote is whole characters", () => {
  assert.equal(around("aaa water bbb", 4, 5, 2), "…a water b…");
  assert.equal(around("water", 0, 5), "water");
  assert.ok(around(`${"🙂".repeat(300)}Xhello${"🙂".repeat(300)}`, 601, 5).isWellFormed());
  assert.equal(oneLine(" a\n\tb "), "a b");
});

test("half a line that a killed run left is ignored and does not spoil the next one", async () => {
  const { go, out } = await run();
  writeFileSync(join(out, "answers.jsonl"), '{"key":"x","content":"{');
  assert.equal((await go()).rows.length, 5);
  appendFileSync(join(out, "answers.jsonl"), '{"key":"y"');
  assert.equal((await go()).usage.calls, 0);
});

test("the token count is higher for Chinese than for English of the same length", () => {
  assert.ok(countTokens("水温应该是九十五度") > countTokens("water 95!"));
});

test("options that would run without a limit are refused", () => {
  assert.throws(() => options(["--run"]), /--max-calls/u);
  assert.throws(() => options(["--run", "--max-calls", "0"]), /max-calls/u);
  assert.throws(() => options(["--max-cost", "1"]), /--price-in/u);
  assert.throws(() => options(["--price-in", "1"]), /both/u);
  assert.throws(() => options(["--questions", "everything"]), /questions/u);
  const out = (space) => options(["--space", space]).out;
  assert.equal(out("default"), join(".cache", "library-table", "default"));
  assert.equal(new Set(["ext:用户", "ext:客户", "ext:a.b", "ext:a_b", "ext:a@b", "../x"].map(out)).size, 6);
  assert.ok(out("../x").startsWith(join(".cache", "library-table", "_x-")));
});

test("the score counts what was found, false alarms and how topics match", () => {
  const entry = (id, topic) => ({ id, path: `/${id}`, author: "you", topic, text: "" });
  const pair = (id, verdict, a, b) => ({ id, verdict, type: "x", a: { entry: a, quote: "q" }, b: { entry: b, quote: "q" } });
  const library = { entries: [entry("a", "t"), entry("b", "t"), entry("c", "s"), entry("d", "s")], pairs: [pair("c1", "contradiction", "a", "b"), pair("n1", "compatible", "c", "d")] };
  const rowOf = (id) => ({ id: `ent_${id}`, path: `/${id}`, author: "you", statements: [{ quote: "q" }] });
  const found = (verdict, a, b) => ({ verdict, sides: [{ entry: `ent_${a}` }, { entry: `ent_${b}` }] });
  const result = {
    rows: ["a", "b", "c", "d"].map(rowOf), topics: { topics: [{ entries: ["ent_a", "ent_b", "ent_c"] }, { entries: ["ent_d"] }] },
    contradictions: { pairs: [found("compatible", "b", "a"), found("contradiction", "a", "b"), found("contradiction", "c", "d"), found("contradiction", "a", "d")] },
  };
  const { contradictionsFound, lookAlikesReportedAsContradictions, otherPairsReportedAsContradictions, topics } = score(library, result);
  assert.deepEqual([contradictionsFound, lookAlikesReportedAsContradictions, otherPairsReportedAsContradictions], ["1 of 1", "1 of 1", ["a d"]]);
  assert.deepEqual([topics.precision, topics.recall], [0.33, 0.5]);
});

test("a few texts that always fail do not stop a run, also when only they are left", async () => {
  const bad = (text) => /title: (1|7|11|15)\.md/u.test(text);
  const change = (content, _count, _system, body) => (bad(body.messages[1].content) ? [500, { error: { message: "boom" } }] : content);
  const { go, model } = await run({ texts: notes(20), change });
  assert.equal((await go()).rows.length, 16);
  const before = model.requests.length;
  const again = await go(["--jobs", "1"]);
  assert.equal(again.rows.length, 16);
  assert.ok(again.topics);
  assert.deepEqual(again.missing, ["Entries that another run may still read: 4"]);
  // The four texts, and one question whether the server answers at all.
  assert.equal(model.requests.length - before, 5);
  const fail = (url) => (/ent_(3|17|11|15)\/content/u.test(url.pathname) ? [500, { error: { message: "boom" } }, { "retry-after": "0.02" }] : undefined);
  const library = await run({ texts: notes(20), libraryOptions: { fail } });
  assert.equal((await library.go()).rows.length, 16);
});

test("stored answers are used also when the limit is reached early", async () => {
  const texts = notes(12);
  const first = await run({ texts });
  await first.go();
  const changed = await run({ texts: texts.map((entry, at) => (at < 4 ? { ...entry, text: "edited" } : entry)), out: first.out });
  const result = await changed.go(["--out", first.out], "1");
  assert.equal(result.rows.length, 9);
});

test("a report with answers stays when one entry can never be read", async () => {
  const change = (content, _count, _system, body) => (body.messages[1].content.includes("title: b.md") ? [400, { error: { message: "filtered" } }] : content);
  const { go, file } = await run({ change });
  assert.equal((await go()).missing.length, 1);
  const report = file("report.md");
  await go(["--language", "German"], "1");
  assert.equal(file("report.md"), report);
});

test("the estimate names files as they are", async () => {
  const { go, printed } = await run({ texts: [...notes(1), { path: "/my_scans/a_[1].bin" }] });
  await go([], null);
  assert.ok(printed[0].includes(": /my_scans/a_[1].bin"));
});

test("an unfinished run keeps an earlier complete report", async () => {
  const { go, file, out, printed } = await run();
  await go();
  const report = file("report.md");
  await go(["--language", "German"], "1");
  assert.equal(file("report.md"), report);
  assert.match(file("report.partial.md"), /not complete/u);
  assert.match(printed.at(-1), /report\.partial\.md/u);
  await go(["--language", "German"]);
  assert.notEqual(file("report.md"), report);
  assert.equal(existsSync(join(out, "report.partial.md")), false);
});

test("an answer with an error in it counts as no answer", async () => {
  const { go, model } = await run({ texts: notes(9), args: ["--jobs", "1"], change: () => [200, { error: { message: "provider down" } }] });
  await assert.rejects(go(), /^Error: nothing was read: the model API does not answer: provider down/u);
  assert.equal(model.requests.length, 4);
});

test("an entry that is still processed is left for another run", async () => {
  const fail = (url) => (url.pathname.includes("ent_1/") ? [404, { error: { code: "content_not_ready", message: "Version content is not ready" } }] : undefined);
  const { go, printed } = await run({ texts: notes(3), libraryOptions: { fail } });
  assert.deepEqual((await go()).missing, ["Entries that another run may still read: 1"]);
  await go([], null);
  assert.match(printed.at(-1), /1: Version content is not ready: \/1\.md/u);
  assert.match(printed.at(-1), /not in this estimate/u);
});

test("planned topics are shown when nothing was placed in them", async () => {
  const { go, file } = await run({ args: ["--questions", "topics"] });
  const result = await go(["--questions", "topics"], "6");
  assert.deepEqual(result.topics.topics.map((topic) => topic.name).sort(), ["bikes", "tea"]);
  assert.match(file("report.md"), /not asked, or gave no usable answer/u);
});

test("a server that repeats a key does not bring it into a file or on the screen", async () => {
  const model = await run({ args: ["--jobs", "1"], change: (content, count) => (count > 1 ? [401, { error: { message: "bad key model-secret" } }] : content) });
  await model.go();
  assert.doesNotMatch(model.file("report.md") + model.file("result.json") + model.printed.join(), /secret/u);
  const library = await run({ libraryOptions: { fail: () => [401, { error: { message: "bad key library-secret" } }] } });
  await assert.rejects(library.go(), (error) => error.message.includes("[key]") && !error.message.includes("secret"));
});

test("a quote is found under links, other quotation marks and escapes, and keeps a mark that means something", () => {
  const find = (text, quote) => quotesIn(text)(quote)?.quote;
  assert.equal(find("See [the manual](https://x.y/z) for 80 degrees.", "See the manual for 80 degrees."), "See [the manual](https://x.y/z) for 80 degrees.");
  assert.equal(find("price is 3\\.5 \\$ each", "price is 3.5 $ each"), "price is 3\\.5 \\$ each");
  assert.equal(find("It is ~~80~~ 90.", "It is 80 90."), "It is ~~80~~ 90.");
  assert.ok(find("Er sagt „Tee ist heiß“.", 'Er sagt "Tee ist heiß".'));
  assert.ok(find("他说「水温八十度」。", "他说“水温八十度”。"));
  assert.equal(find("[Vite](https://v.dev) is the default.", "Vite is the default."), "[Vite](https://v.dev) is the default.");
  assert.equal(find("- Use [Vite](https://v.dev)", "Use Vite"), "Use [Vite](https://v.dev)");
  assert.equal(find("- ok when\n- > 5% of users churn", "> 5% of users churn"), "> 5% of users churn");
  assert.equal(find("The rule: #1 priority", "#1 priority"), "#1 priority");
});

test("a second model answers the questions, at its own price and within the same limit", async () => {
  const usage = { prompt_tokens: 1000, completion_tokens: 1000 };
  const two = { LLM_QUESTIONS_MODEL: "careful" };
  const dear = ["--price-in", "0", "--price-out", "1", "--questions-price-in", "0", "--questions-price-out", "10"];
  const { go, model, file, printed, settings } = await run({ usage, args: dear, env: two });
  const { cost } = await go();
  const by = Map.groupBy(model.requests.map(({ body }) => JSON.parse(body)), (body) => body.model);
  assert.deepEqual([...by.keys()].sort(), ["careful", "m"]);
  assert.ok(by.get("m").every((body) => body.messages[0].content === EXTRACT));
  assert.ok(by.get("careful").every((body) => body.messages[0].content !== EXTRACT));
  assert.ok(Math.abs(cost - (by.get("m").length * 0.001 + by.get("careful").length * 0.01)) < 1e-9);
  assert.equal(JSON.parse(file("result.json")).questionsModel, "careful");
  // Another model for the questions reads nothing again.
  const before = model.requests.length;
  settings.LLM_QUESTIONS_MODEL = "other";
  await go();
  assert.ok(model.requests.slice(before).every(({ body }) => JSON.parse(body).model === "other"));
  // A call of the second model sets aside 16,000 tokens at $10: $0.16.
  const small = await run({ usage, args: [...dear, "--max-cost", "0.1"], env: two });
  const stopped = await small.go();
  assert.equal(stopped.rows.length, 5);
  assert.match(stopped.missing[0], /could pass the limit of \$0\.1/u);
  assert.ok(small.model.requests.every(({ body }) => JSON.parse(body).model === "m"));
  await go(dear, null);
  assert.match(printed.at(-1), /cost .*\$0 and \$1 for the table, \$0 and \$10 for the questions/u);
});

test("two models need two prices, and prices a second model", async () => {
  const one = await run({ args: PRICES, env: { LLM_QUESTIONS_MODEL: "careful" } });
  await assert.rejects(one.go(), /--questions-price-in and --questions-price-out/u);
  const none = await run({ args: [...PRICES, "--questions-price-in", "0", "--questions-price-out", "1"] });
  await assert.rejects(none.go(), /LLM_QUESTIONS_MODEL/u);
  assert.equal(one.model.requests.length + none.model.requests.length, 0);
  assert.throws(() => options(["--questions-price-in", "1", "--questions-price-out", "1"]), /--price-in/u);
});

test("a lower limit for one answer leaves more room under the cost limit", async () => {
  const limited = [...PRICES, "--max-cost", "0.5"];
  const wide = await run({ args: limited });
  await assert.rejects(wide.go(), /could pass the limit of \$0\.5/u);
  const { go, model } = await run({ args: [...limited, "--max-output", "1000"] });
  assert.deepEqual((await go()).missing, []);
  assert.ok(model.requests.every(({ body }) => JSON.parse(body).max_tokens === 1000));
});

test("two entries that contradict each other several times are one item in the report, with every quote", async () => {
  const issues = ["How hot?", "How long?", "Which pot?"];
  const text = (value) => `subject tea\n${issues.map((issue) => `@ ${issue} | ${value}`).join("\n")}`;
  const { go, file } = await run({ texts: [{ path: "/a.md", text: text("one") }, { path: "/b.md", text: text("two") }, { path: "/c.md", text: "@ How hot? | three" }] });
  const { pairs } = (await go()).contradictions;
  assert.equal(pairs.length, 5);
  const report = file("report.md");
  assert.match(report, /5 contradictions between 3 pairs of entries/u);
  assert.deepEqual(report.match(/^### \d+\. .*$/gmu).length, 3);
  const [item] = report.split(/^### \d+\. /gmu).filter((part) => part.includes("/a.md, ") && part.includes("/b.md, "));
  assert.match(item, /Also between these two:/u);
  for (const issue of issues) for (const value of ["one", "two"]) assert.ok(item.includes(`@ ${issue} \\| ${value}`), `${issue} ${value}`);
  // Each quote names its entry, and marks inside a quote cannot make it look like two.
  for (const [name, value] of [["/a.md", "one"], ["/b.md", "two"]]) assert.equal(item.split(`  - ${name}: @ `).length - 1, 2, value);
  for (const line of item.split("\n").filter((part) => part.startsWith("  - "))) assert.match(line, /a\.md: .*one$|b\.md: .*two$/u);
});

test("changes between two entries are one item of their own, with every quote", async () => {
  const texts = [
    { path: "/a.md", text: "@ How hot? | 80\n@ How long? | 3 min\n@ Which pot? | glass" },
    { path: "/b.md", text: "@ How hot? | 90, replaces 80\n@ How long? | 5 min, replaces 3 min\n@ Which pot? | iron" },
  ];
  const { go, file } = await run({ texts });
  await go();
  const [against, changed] = file("report.md").split("## Positions that changed");
  assert.equal(against.match(/^### \d+\. /gmu).length, 1);
  assert.equal(changed.split("## A topic")[0].match(/^### \d+\. /gmu).length, 1);
  assert.match(against, /glass[\s\S]*iron/u);
  for (const quote of ["80", "90, replaces", "3 min", "5 min, replaces"]) assert.ok(changed.includes(`\\| ${quote}`), quote);
  assert.doesNotMatch(against, /replaces/u);
});

test("an answer that was cut is paid for again only with a higher limit", async () => {
  for (const [step, name] of [[EXTRACT, "a table"], [GROUP, "grouping"], [TOPICS, "planning"]]) {
    const change = (content, _count, system, body) => (system.startsWith(step) && body.max_tokens < 2000 && body.messages[1].content.length > 0 ? { content: "{", finish: "length" } : content);
    const { go, model, printed } = await run({ texts: notes(4, () => "@ Q? | a"), change });
    const low = ["--max-output", "1000"];
    if (step === EXTRACT) await assert.rejects(go(low), /longer than 1,000 tokens.*--max-output.*4 model calls/u);
    else assert.ok((await go(low)).missing.some((gap) => /longer than 1,000 tokens.*--max-output above 1,000/u.test(gap)), name);
    const before = model.requests.length;
    if (step === EXTRACT) await assert.rejects(go(low), /--max-output/u);
    else await go(low);
    assert.equal(model.requests.length, before, `${name} is not asked again`);
    assert.deepEqual((await go(["--max-output", "3000"])).missing, [], name);
    assert.ok(printed.length > 0);
  }
});

test("a limit that cuts every answer stops the run early", async () => {
  const { go, model } = await run({ texts: notes(30), args: ["--jobs", "1", "--max-output", "10"], change: () => ({ content: "{", finish: "length" }) });
  await assert.rejects(go(), /--max-output/u);
  assert.equal(model.requests.length, 5);
});

test("each model keeps the name of its own limit", async () => {
  const change = (content, _count, _system, body) => (body.model === "m" && body.max_tokens ? [400, { error: { message: "use max_completion_tokens" } }] : content);
  const { go, model } = await run({ change, env: { LLM_QUESTIONS_MODEL: "careful" } });
  assert.deepEqual((await go()).missing, []);
  const bodies = model.requests.map(({ body }) => JSON.parse(body));
  assert.ok(bodies.filter((body) => body.model === "careful").every((body) => body.max_tokens && !body.max_completion_tokens));
});

test("the estimate asks for the prices of a second model", async () => {
  const { go, printed } = await run({ args: PRICES, env: { LLM_QUESTIONS_MODEL: "careful" } });
  await assert.rejects(go(PRICES, null), /--questions-price-in and --questions-price-out/u);
  await go([], null);
  assert.match(printed.at(-1), /For a cost/u);
});

test("when only cut answers are left, the run says what helps", async () => {
  const change = (content, _count, system, body) => (system === EXTRACT && body.messages[1].content.includes("title: 2.md") ? { finish: "length" } : content);
  const { go, file, printed } = await run({ texts: notes(4), change });
  await go();
  // A lower limit does not hide which one is needed.
  const again = await go(["--max-output", "1000"]);
  assert.equal(again.usage.calls, 0);
  assert.deepEqual(again.missing, ["Answers longer than 16,000 tokens: 1. To ask for them again, give a --max-output above 16,000"]);
  assert.match(printed.at(-2), /^Not complete\. Run it again with a higher --max-output\./u);
  assert.match(file("report.md"), /not complete\. Run it again with a higher --max-output/u);
  assert.doesNotMatch(file("report.md"), /same command/u);
});

test("cut answers are counted for each model on its own", async () => {
  const cuts = (step, count) => { let left = count; return (content, _count, system) => (system.startsWith(step) && left-- > 0 ? { finish: "length" } : content); };
  const table = cuts(EXTRACT, 4);
  const grouping = cuts(GROUP, 1);
  const change = (...given) => { const first = table(...given); return typeof first === "string" ? grouping(...given) : first; };
  const texts = notes(8, () => "@ Q? | a").toReversed();
  // The four oldest are read; the four cut ones come last.
  const late = (content, count, system, body) => (count <= 4 ? content : change(content, count, system, body));
  const { go } = await run({ texts, args: ["--jobs", "1"], change: late, env: { LLM_QUESTIONS_MODEL: "careful" } });
  const result = await go();
  assert.equal(result.usage.cut, 5);
  assert.ok(result.topics);
  const five = await run({ texts: notes(9), args: ["--jobs", "1"], change: (content, count) => (count <= 2 ? content : { finish: "length" }) });
  const stopped = await five.go();
  assert.equal(stopped.usage.cut, 5);
  assert.equal(stopped.unread.filter((item) => /answer was longer/u.test(item.reason)).length, 5);
  assert.equal(stopped.unread.filter((item) => /not reached/u.test(item.reason)).length, 2);
});
