// The real Claude Code and Codex, in two checkouts, hand work over through one Space. A script plays the model, so it
// needs no account and costs nothing. Uses the engine in MIRABASE_API_URL and MIRABASE_API_KEY, or a stub without them.
import { openSpace } from "../stub-mirabase/space.mjs";
import { makeCheckout } from "./test/checkout.mjs";
import { run, version } from "./test/programs.mjs";

const steps = [
  ["claude", "payments", "The retry loop in src/pay.ts has no limit. It can charge a card twice."],
  ["codex", "payments-fix", "Capped the retries at 3 and added an idempotency key in src/pay.ts."],
  ["claude", "payments", "Reviewed both reports against the diff. The fix is complete."],
];
for (const program of ["claude", "codex"]) {
  if (!version(program)) {
    console.error(`${program} is not installed. \`npm test\` runs without it.`);
    process.exit(1);
  }
  console.log(`${program}: ${version(program)}`);
}
const space = await openSpace("subagent-handoff-demo");
console.log(`Mirabase: ${space.engine}`);
const checkouts = Object.fromEntries(["payments", "payments-fix"].map((name) => [name, makeCheckout(name, space)]));
try {
  for (const [index, [program, name, report]] of steps.entries()) {
    const { code, output, received } = await run(program, checkouts[name], report);
    if (code !== 0) throw new Error(`${program} ended with ${code}\n${output}`);
    const earlier = steps.slice(0, index).filter(([, , text]) => received.includes(text));
    console.log(`\n${index + 1}. ${program} in ${name}: its subagent started with ${earlier.length} earlier report(s)`);
    for (const [from, , text] of earlier) console.log(`   from ${from}: ${text}`);
    console.log(`   its report: ${report}`);
  }
  console.log("\nIn the Space:");
  for (const path of await space.list("/subagents")) console.log(`  ${path}`);
} finally {
  for (const checkout of Object.values(checkouts)) checkout.remove();
  await space.close();
}
