// The real Claude Code and Codex with a scripted model. Skipped when one of them is not installed.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { openSpace } from "../../stub-mirabase/space.mjs";
import { fire, makeCheckout } from "./checkout.mjs";
import { run, version } from "./programs.mjs";

const missing = ["claude", "codex", "python3"].filter((program) => !version(program));

test("a report goes from Claude Code to Codex and back", { skip: missing.some((name) => name !== "python3") && `not installed: ${missing}` }, async (t) => {
  const space = await openSpace("subagent-programs-test");
  const one = makeCheckout("payments", space);
  const two = makeCheckout("payments-fix", space);
  t.after(async () => {
    one.remove();
    two.remove();
    await space.close();
  });
  const first = await run("claude", one, "FINDING-1: the retry loop has no limit.");
  assert.equal(first.code, 0, first.output);
  assert.ok(!first.received.includes("mirabase_reports"));

  const second = await run("codex", two, "FINDING-2: capped the retries at 3.");
  assert.equal(second.code, 0, second.output);
  assert.match(second.received, /FINDING-1/, second.output);

  const third = await run("claude", one, "Checked both.");
  assert.match(third.received, /FINDING-2/, third.output);
  assert.match(third.received, /FINDING-1/);
  assert.equal((await space.list("/subagents")).length, 3);
});

test("Codex passes a report of 5,600 Chinese characters on without a cut", { skip: missing.includes("codex") }, async (t) => {
  const space = await openSpace("subagent-long-test");
  const checkout = makeCheckout("payments", space);
  t.after(async () => {
    checkout.remove();
    await space.close();
  });
  const report = "重试循环没有上限会重复扣款。".repeat(400);
  await fire(checkout, "Claude Code", { hook_event_name: "SubagentStop", agent_id: "a1", agent_type: "Explore", last_assistant_message: report });
  assert.ok((await run("codex", checkout, "Done.")).received.includes(report));
});

test("Claude Code passes on all it gets when max_characters is higher than its own limit", { skip: missing.includes("claude") }, async (t) => {
  const space = await openSpace("subagent-limit-test");
  const checkout = makeCheckout("payments", space, { max_characters: 14_000 });
  t.after(async () => {
    checkout.remove();
    await space.close();
  });
  const report = Array.from({ length: 1000 }, (_, i) => `finding ${i}`).join(", ");
  await fire(checkout, "Codex", { hook_event_name: "SubagentStop", agent_id: "a1", agent_type: "worker", last_assistant_message: report });
  const { received } = await run("claude", checkout, "Done.");
  assert.ok(received.includes(report.slice(0, 8_500)));
  assert.match(received, /\[cut: the whole report is in /);
});

// A person sees only what the program shows in its terminal, and neither shows a warning of the subagent hooks.
for (const program of ["claude", "codex"]) {
  const skip = [program, "python3"].some((name) => missing.includes(name)) && `needs ${program} and python3`;
  test(`${program} shows in its terminal that Mirabase refuses the key`, { skip }, async (t) => {
    const space = await openSpace("subagent-warning-test");
    const checkout = makeCheckout("payments", space);
    t.after(async () => {
      checkout.remove();
      await space.close();
    });
    writeFileSync(`${checkout.root}/agent.env`, `export MIRABASE_API_URL='${space.url}'\nexport AGENT_KEY='mb_live_wrong'\n`);
    const { output } = await run(program, checkout, "Done.", { terminal: true });
    assert.match(output, /Mirabase subagent handoff: HTTP 401/);
  });
}
