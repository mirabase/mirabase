// Chat models behind an OpenAI-compatible API, with one limit on calls and cost, and a file of finished answers so that
// a stopped run goes on where it was.
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, readFileSync } from "node:fs";
import { pause, waitSeconds } from "./mirabase.mjs";

const TRIES = 5;
const ANSWERS = 2;
/** This many cut answers one after the other mean that the limit is too low for this model. */
const CUTS = 5;
/** After this many failures one after the other, the server is asked whether it answers at all. */
export const DOWN = 3;
export const PROBE = "Reply with {} and nothing else.";
const NOT_CONNECTED = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"];

/** The run cannot go on: a limit is reached, a key is refused, or a server is down. What is finished stays finished. */
export class Stopped extends Error {}

/** The answer was cut at the limit. Only a higher limit helps. */
export class TooLong extends Error {}

/**
 * A rough token count, on the high side: tokenizers differ, and the bill counts what the model reports. Characters
 * outside Latin scripts often take a token each or more.
 */
export function countTokens(text) {
  const wide = (text.match(/[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/gu) ?? []).length;
  return Math.ceil(wide * 1.3 + (text.length - wide) / 3);
}
export const costOf = (usage, prices) => (usage.input * prices.input + usage.output * prices.output) / 1e6;

function parseJson(content) {
  // Some models put their thinking in front of the answer.
  const answer = content.trimStart().startsWith("<think>") ? content.slice(content.lastIndexOf("</think>")) : content;
  const from = answer.indexOf("{");
  const to = answer.lastIndexOf("}");
  if (from < 0 || to < from) throw new Error("the answer holds no JSON object");
  return JSON.parse(answer.slice(from, to + 1));
}

/** Reads the finished answers and leaves the file ready for more. A killed run can leave half a line at the end. */
function openAnswers(file) {
  const stored = existsSync(file) ? readFileSync(file, "utf8") : "";
  appendFileSync(file, stored === "" || stored.endsWith("\n") ? "" : "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
  return new Map(stored.split("\n").flatMap((line) => {
    try {
      const { key, ...answer } = JSON.parse(line);
      return [[key, answer]];
    } catch {
      return [];
    }
  }));
}

/** `ask` and `has` belong to `model`; `also` gives the same for another model within the same limits. */
export function openModel({ baseUrl, key, model, file, maxCalls, maxCost = Infinity, prices, maxOutput = 16_000 }) {
  const finished = openAnswers(file);
  const used = { calls: 0, reused: 0, input: 0, output: 0, uncounted: 0, cut: 0, cutAt: 0 };
  let spent = 0;
  const running = new Set();
  let reserved = 0;
  let lost = 0;
  let probing;
  const cutsInARow = new Map();
  const limitFields = new Map();

  // A server can repeat the key that it was sent.
  const shown = (text) => (key ? String(text).replaceAll(key, "[key]") : String(text)).slice(0, 300);

  function book({ prices }, input, output, counted = true) {
    if (prices) spent += costOf({ input, output }, prices);
    used.input += input;
    used.output += output;
    if (!counted) used.uncounted++;
  }

  async function post(via, system, user, input) {
    // The call may have been answered and billed all the same: it counts in full and is not sent again.
    const lose = (reason) => {
      book(via, input, maxOutput, false);
      lost++;
      throw new Error(`the model API does not answer: ${reason}`);
    };
    for (let attempt = 1; ; attempt++) {
      const field = limitFields.get(via.model) ?? "max_tokens";
      let response;
      let body;
      try {
        response = await fetch(`${baseUrl.replace(/\/+$/u, "")}/chat/completions`, {
          method: "POST", redirect: "manual", signal: AbortSignal.timeout(300_000),
          headers: { "content-type": "application/json", ...(key && { authorization: `Bearer ${key}` }) },
          body: JSON.stringify({ model: via.model, [field]: maxOutput, messages: [{ role: "system", content: system }, { role: "user", content: user }] }),
        });
        body = response.ok ? await response.json() : await response.text();
      } catch (error) {
        const reason = error.cause?.code ?? error.cause?.message ?? error.name;
        if (NOT_CONNECTED.includes(reason)) throw new Stopped(`cannot reach the model API: ${reason}`);
        lose(reason);
      }
      if (response.ok) {
        const choice = body?.choices?.[0];
        if (!choice) lose(shown(body?.error?.message ?? "HTTP 200 without a choice"));
        lost = 0;
        const { prompt_tokens, completion_tokens, total_tokens } = body?.usage ?? {};
        const counted = prompt_tokens >= 0 && completion_tokens >= 0;
        // Some APIs count thinking in the total only.
        if (counted) book(via, prompt_tokens, Math.max(completion_tokens, (total_tokens ?? 0) - prompt_tokens));
        else book(via, input, maxOutput, false);
        return { content: String(choice.message?.content ?? ""), cut: choice.finish_reason === "length" };
      }
      const { status } = response;
      const reason = `HTTP ${status} ${shown(body)}`;
      if (status === 400 && field === "max_tokens" && body.includes("max_completion_tokens")) {
        limitFields.set(via.model, "max_completion_tokens");
        attempt--;
        continue;
      }
      if ([401, 402, 403, 404].includes(status) || status < 400) throw new Stopped(`the model API refuses the request: ${reason}`);
      if ([429, 503, 529].includes(status)) {
        if (attempt === TRIES) throw new Stopped(`the model API is busy: ${reason}`);
        await pause(waitSeconds(response, attempt - 1) * 1000);
        continue;
      }
      if (status >= 500) lose(reason);
      throw new Error(`the model API refuses this text: ${reason}`);
    }
  }

  /** Tells a server that is down from texts that it cannot answer. */
  async function probe(via) {
    try {
      await call(via, PROBE, "{}");
    } catch (error) {
      throw error instanceof Stopped ? error : new Stopped(error.message);
    } finally {
      probing = undefined;
    }
  }

  async function send(via, system, user) {
    if (lost >= DOWN) await (probing ??= probe(via));
    return call(via, system, user);
  }

  async function call(via, system, user) {
    const input = countTokens(system + user);
    const most = via.prices ? costOf({ input, output: maxOutput }, via.prices) : 0;
    // The most a call can cost is set aside before it starts. When there is no room, a running call may give some back.
    while (running.size > 0 && used.calls < maxCalls && spent + reserved + most > maxCost) await Promise.race(running);
    if (used.calls >= maxCalls) throw new Stopped(`the limit of ${maxCalls} model calls is reached`);
    if (spent + most > maxCost) throw new Stopped(`the next call could pass the limit of $${maxCost}`);
    used.calls++;
    reserved += most;
    const { promise, resolve } = Promise.withResolvers();
    running.add(promise);
    try {
      return await post(via, system, user, input);
    } finally {
      reserved -= most;
      running.delete(promise);
      resolve();
    }
  }

  const idOf = (via, system, user) => createHash("sha256").update(JSON.stringify([via.model, system, user])).digest("hex");

  function keep(id, answer) {
    finished.set(id, answer);
    try {
      appendFileSync(file, `${JSON.stringify({ key: id, ...answer })}\n`);
    } catch (error) {
      throw new Stopped(`cannot keep the answers in ${file}: ${error.code}`);
    }
  }

  function tooLong(limit) {
    used.cut++;
    used.cutAt = Math.max(used.cutAt, limit);
    throw new TooLong(`the model's answer was longer than ${limit.toLocaleString("en-US")} tokens: give a higher --max-output`);
  }

  /** Asks for one JSON object. `check` turns it into the result, or throws when it is not usable. */
  async function ask(via, system, user, check) {
    const id = idOf(via, system, user);
    const stored = finished.get(id);
    if (stored?.cut >= maxOutput) tooLong(stored.cut);
    if (stored?.content !== undefined) {
      const result = check(parseJson(stored.content));
      used.reused++;
      return result;
    }
    let problem;
    for (let answer = 0; answer < ANSWERS; answer++) {
      if (cutsInARow.get(via.model) >= CUTS) throw new Stopped(`${CUTS} answers in a row were longer than ${maxOutput.toLocaleString("en-US")} tokens: give a higher --max-output`);
      const { content, cut } = await send(via, system, user);
      if (cut) {
        // The same limit would cut it again: it is kept, so that another run does not pay for that.
        keep(id, { cut: maxOutput });
        cutsInARow.set(via.model, (cutsInARow.get(via.model) ?? 0) + 1);
        tooLong(maxOutput);
      }
      cutsInARow.delete(via.model);
      let result;
      try {
        result = check(parseJson(content));
      } catch (error) {
        problem = error;
        continue;
      }
      keep(id, { content });
      return result;
    }
    throw new Error(`the model gave no usable answer: ${problem.message}`);
  }
  const askWith = (via) => ({
    ask: (system, user, check) => ask(via, system, user, check),
    has: (system, user) => finished.get(idOf(via, system, user))?.content !== undefined,
  });
  return { ...askWith({ model, prices }), also: askWith, used, cost: () => (prices ? spent : undefined) };
}

/** Runs `work` over the items, a few at a time. Returns the reason when the run has to stop; then no new item starts. */
export async function each(items, jobs, work) {
  const queue = items.entries();
  let stop;
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, async () => {
    for (const [index, item] of queue) {
      if (stop) return;
      try {
        await work(item, index);
      } catch (error) {
        stop ??= error;
      }
    }
  }));
  if (stop && !(stop instanceof Stopped)) throw stop;
  return stop?.message;
}
