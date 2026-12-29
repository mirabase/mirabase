import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { detectAll, expandInputs, planInputs } from "../src/index.js";
import { type FixtureEntry, zip } from "./zip-fixture.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "notion-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const team = "Team " + "1".repeat(32);
const first = "Plan " + "2".repeat(32);
const second = "Plan " + "3".repeat(32);
const tasks = "My Tasks " + "4".repeat(32);
const row = "Review " + "5".repeat(32);
const url = (name: string) => name.replaceAll(" ", "%20");
const archive = (entries: FixtureEntry[]) => {
  const file = join(dir, "export.zip");
  writeFileSync(file, zip(entries));
  return expandInputs([file]);
};

test("the ZIP and unpacked tree agree on paths, links, databases and row pages", () => {
  const entries = [
    { name: `${team}.md`, data: `[A](${url(team)}/${url(first)}.md) [B](${url(team)}/${url(second)}.md#notes)` },
    { name: `${team}/${first}.md`, data: `[Tasks](${url(tasks)}.csv)` },
    { name: `${team}/${second}.md`, data: `[Review](${url(tasks)}/${url(row)}.md)` },
    { name: `${team}/${tasks}.csv`, data: '\uFEFFName,Notes,Owner\r\nReview,"one, ""two""\r\nthree|four",\r\nShip,Done,Ana' },
    { name: `${team}/${tasks}/${row}.md`, data: `[Back](../../${url(team)}.md)` },
  ];
  const folder = join(dir, "Unpacked");
  for (const { name, data } of entries) {
    const path = join(folder, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  }
  const zipped = archive(entries.toReversed());
  const unpacked = expandInputs([folder]);
  for (const inputs of [zipped, unpacked]) expect(detectAll(inputs)).toMatchObject({ detection: { source: "notion" } });
  const plan = planInputs("notion", zipped);
  expect(planInputs("notion", unpacked)).toEqual(plan);
  expect(plan.skipped).toEqual([]);
  expect(plan.items).toHaveLength(5);
  expect(Object.fromEntries(plan.items.filter((item) => item.type === "file").map((item) => [item.path, item.text]))).toEqual({
    "/imports/notion/Team.md": "[A](Team/Plan.md) [B](Team/Plan%20%282%29.md#notes)",
    "/imports/notion/Team/Plan.md": "[Tasks](My%20Tasks.md)",
    "/imports/notion/Team/Plan (2).md": "[Review](My%20Tasks/Review.md)",
    "/imports/notion/Team/My Tasks.md": '| Name | Notes | Owner |\n| --- | --- | --- |\n| Review | one, "two"<br>three\\|four |  |\n| Ship | Done | Ana |\n',
    "/imports/notion/Team/My Tasks/Review.md": "[Back](../../Team.md)",
  });
});

test("the lower id wins even when the other name sorts first, and each page keeps its folder", () => {
  const other = second.toUpperCase();
  const inputs = archive([
    { name: `${other}.md`, data: `[Details](${url(other)}/${url(row)}.md)` },
    { name: `${other}/${row}.md`, data: `[Parent](../${url(other)}.md)` },
    { name: `${first}.md`, data: "plain" },
    { name: `Plan (2) ${"6".repeat(32)}.md`, data: "literal" },
  ]);
  const plan = planInputs("notion", inputs);
  expect(plan.items).toHaveLength(4);
  expect(plan.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: "/imports/notion/Plan.md", text: "plain" }),
    expect.objectContaining({ path: "/imports/notion/Plan (2).md", text: "literal" }),
    expect.objectContaining({ path: "/imports/notion/PLAN (3).md", text: "[Details](PLAN%20%283%29/Review.md)" }),
    expect.objectContaining({ path: "/imports/notion/PLAN (3)/Review.md", text: "[Parent](../PLAN%20%283%29.md)" }),
  ]));
});

test("only links to imported files change, never examples, images, missing or external destinations", () => {
  const page = url(first) + ".md";
  const link = `[go](${page})`;
  const same = [
    `[web](https://example.org/${page}) [outside](../${page}) [abs](/${page})`,
    `[broken](%xx) [local](#somewhere) [missing](${url(second)}.md)`,
    `[asset](files/image.png) !${link} \\${link}`,
    "``" + link + "``",
    "```md", link, "```",
  ].join("\r\n");
  const inputs = archive([
    { name: team + ".md", data: `${same}\r\n[[Q1] Plan](${page}?view=list#notes "Read") [raw](<${first}.md>)\r\n[ref]: ${page}` },
    { name: first + ".md", data: "content" },
  ]);
  expect(planInputs("notion", inputs).items).toContainEqual(expect.objectContaining({
    path: "/imports/notion/Team.md",
    text: `${same}\r\n[[Q1] Plan](Plan.md?view=list#notes "Read") [raw](<Plan.md>)\r\n[ref]: Plan.md`,
  }));
});

test("a database alone is recognizable, including Notion's all-rows variant", () => {
  const inputs = archive([{ name: `${tasks}_all.csv`, data: "Task,Owner\nShip,Ana\n" }]);
  expect(detectAll(inputs)).toMatchObject({ detection: { source: "notion" } });
  expect(planInputs("notion", inputs).items[0]).toMatchObject({ path: "/imports/notion/My Tasks (all).md", text: "| Task | Owner |\n| --- | --- |\n| Ship | Ana |\n" });
});

test("invalid and skipped files never become link targets", () => {
  const link = `[Tasks](${url(tasks)}.csv)`;
  const inputs = archive([
    { name: team + ".md", data: link },
    { name: tasks + ".csv", data: 'A,B\none,"two' },
    { name: first + ".csv", data: "A,B\none\n" },
    { name: second + ".md", data: " " },
    { name: row + ".md", data: Buffer.from([0xff]) },
    { name: ".trash/" + first + ".md", data: "private", badChecksum: true },
    { name: "asset.png", data: "", badChecksum: true },
    { name: "large " + "6".repeat(32) + ".md", data: "", declaredSize: 17 * 1024 * 1024 },
  ]);
  const plan = planInputs("notion", inputs);
  expect(plan.items).toEqual([expect.objectContaining({ text: link })]);
  expect(plan.read).toBe(8);
  expect(Object.fromEntries(plan.skipped.map((skip) => [skip.reason, skip.count]))).toEqual({
    invalid_csv: 2, empty: 1, not_text: 1, hidden_folder: 1, attachment: 1, too_large: 1,
  });
});

test("ordinary Markdown folders are not detected as Notion exports", () => {
  const inputs = archive([{ name: "Plan.md", data: "hello" }, { name: ".trash/" + first + ".md", data: "ignore" }]);
  expect(detectAll(inputs)).toMatchObject({ detection: { source: "markdown" } });
});

test("merging exports must not rename a page after links have been resolved", () => {
  const other = join(dir, "other");
  mkdirSync(other);
  writeFileSync(join(other, second + ".md"), "other");
  const inputs = archive([{ name: first + ".md", data: "first" }]);
  expect(() => planInputs("notion", [...inputs, ...expandInputs([other])])).toThrow(/overlapping paths/u);
  expect(planInputs("notion", [...inputs, ...inputs]).items).toHaveLength(1);
  const nested = archive([{ name: `Plan.md ${"6".repeat(32)}/${row}.md`, data: "nested" }]);
  expect(() => planInputs("notion", [...nested, ...expandInputs([other])])).toThrow(/overlapping paths/u);
});

test("long Unicode names stay within the Space limits and excessively deep pages are skipped", () => {
  const title = "計".repeat(90);
  const inputs = archive([
    { name: `${title} ${"a".repeat(32)}.md`, data: "wide" },
    { name: "level/".repeat(62) + first + ".md", data: "deep" },
  ]);
  const plan = planInputs("notion", inputs);
  expect(plan.items).toEqual([expect.objectContaining({ path: `/imports/notion/${title.slice(0, 77)}.md` })]);
  expect(plan.skipped).toEqual([{ reason: "long_path", count: 1 }]);
});
