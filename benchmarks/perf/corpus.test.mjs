import assert from "node:assert/strict";
import { test } from "node:test";
import { corpus } from "./corpus.mjs";

test("the same seed reproduces files byte for byte, including the prefix of a larger run", () => {
  const repeat = corpus(1000, 0);
  const larger = corpus(100000, 0);
  for (const file of corpus(1000, 0)) {
    assert.deepEqual(Buffer.from(repeat.next().value.body), Buffer.from(file.body));
    assert.deepEqual(larger.next().value, file);
  }
  assert.ok(repeat.next().done);
  assert.notEqual(corpus(1, 0).next().value.body, corpus(1, 1).next().value.body);
});

test("each document has a unique path and matching search and context prompts", () => {
  const paths = new Set();
  const counts = { markdown: 0, conversation: 0, csv: 0 };
  for (const { path, body, contentType, kind, query, task } of corpus(1000, 42)) {
    counts[kind]++;
    paths.add(path);
    assert.match(path, /^\/bench\/\d+\/ticket-\d+\.(md|csv)$/u);
    const ticket = path.match(/ticket-\d+/u)[0];
    for (const text of [body, query, task]) assert.ok(text.includes(ticket));
    if (kind === "csv") {
      assert.equal(contentType, "text/csv");
      assert.ok(path.endsWith(".csv"));
      const rows = body.trimEnd().split("\n");
      assert.equal(rows.length, 3);
      for (const row of rows) assert.equal(row.split(",").length, 5);
    } else {
      assert.equal(contentType, "text/markdown");
      assert.ok(path.endsWith(".md"));
    }
  }
  assert.equal(paths.size, 1000);
  assert.deepEqual(counts, { markdown: 790, conversation: 200, csv: 10 });
});

test("rejects invalid sizes and seeds before yielding a file", () => {
  for (const size of [0, -1, 1.5, Infinity]) assert.throws(() => corpus(size, 0).next(), /size/u);
  for (const seed of [-1, 0.25, 2 ** 32, NaN]) assert.throws(() => corpus(1, seed).next(), /seed/u);
});
