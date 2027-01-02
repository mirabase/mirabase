import assert from "node:assert/strict";
import { test } from "node:test";
import { runComparison } from "./compare.mjs";
import { check, checkLostEdit, runCase } from "./run.mjs";

// One versioned file. The stale writer can overwrite the winner only without If-Match.
function file() {
  let text;
  let version = 0;
  return async ({ method, headers, body }) => {
    const etag = `"v${version}"`;
    if (method === "GET") return new Response(text, { headers: { etag } });
    if (headers["if-match"] && headers["if-match"] !== etag) {
      return Response.json({ error: { code: "precondition_failed" } }, { status: 412 });
    }
    text = body;
    version++;
    return Response.json({ version_id: `v${version}` }, { status: version === 1 ? 201 : 200 });
  };
}

test("a blind overwrite loses the first accepted edit, whichever agent goes first", async () => {
  for (const seed of [0, 1]) {
    const { steps, summary } = await runCase(1, file(), seed);
    assert.equal(summary.requests, 6);
    assert.deepEqual(check(1, steps).lost, [steps[3].task]);
    assert.equal(summary.result, "lost edit");
  }
});

test("the stale writer reads again and retries once with the winner's ETag", async () => {
  const { steps, summary } = await runCase(4, file());
  assert.deepEqual(steps.map((step) => step.status), [201, 200, 200, 200, 412, 200, 200, 200]);
  assert.equal(steps[6].ifMatch, '"v2"');
  assert.equal(summary.result, "recovered");
  assert.equal(summary.retries, 1);
});

test("a correct final list cannot hide a retry that reused the refused version", async () => {
  const { steps } = await runCase(4, file());
  const [, , , winner, conflict, reread, retry] = steps;
  winner.version = "v1";
  reread.etag = conflict.ifMatch;
  retry.ifMatch = conflict.ifMatch;
  assert.equal(check(4, steps).result, "no recovery");
});

test("removing the first accepted edit is detected without altering the recorded run", async () => {
  for (const seed of [0, 1]) {
    const { steps } = await runCase(4, file(), seed);
    const original = structuredClone(steps);
    assert.deepEqual(checkLostEdit(steps), { removed: steps[3].task, result: "lost edit", passed: true });
    assert.deepEqual(steps, original);
  }
});

test("a duplicate still fails when a plain overwrite also lost a task", async () => {
  const { steps } = await runCase(1, file());
  steps.at(-1).text += steps[4].task + "\n";
  assert.deepEqual(check(1, steps), { result: "duplicate edit", lost: [steps[3].task] });
});

test("a refusal cannot excuse a duplicated retry", async () => {
  const { steps } = await runCase(4, file());
  steps.at(-1).text += steps[6].task + "\n";
  assert.equal(check(4, steps).result, "duplicate edit");
});

test("a failed request stays in the trace and is not counted as a conflict", async () => {
  const send = file();
  const { steps, summary } = await runCase(4, (request) =>
    request.headers["if-match"] ? Response.json({ error: { code: "rate_limited" } }, { status: 429 }) : send(request),
  );
  assert.equal(summary.result, "error");
  assert.equal(summary.conflicts, 0);
  assert.equal(steps.at(-1).status, 429);
});

// Replay only the evidence the checker can get from the API.
function replay(...responses) {
  return async () => {
    const response = responses.shift();
    if (!response) throw new Error("Unexpected request");
    return response instanceof Response ? response : Response.json(response);
  };
}

const created = (version_id) => Response.json({ version_id }, { status: 201 });
const read = (text, id) => new Response(text, { headers: { etag: `"${id}"` } });
const conflict = (code, status = 409) =>
  Response.json({ error: { code, current_version_id: "v2" } }, { status });
const friday = "Ship: Friday\n";
const monday = "Ship: Monday\n";
const deadline = () => [created("v1"), read(friday, "v1"), read(friday, "v1"), { version_id: "v2" }];

test("a later deadline must link to the edit it replaced, even when the final date is right", async () => {
  for (const parent of ["v2", "v1"]) {
    const history = { data: [
      { id: "v3", updated_from: parent, base_version_id: "v1", stale_base: true },
      { id: "v2", updated_from: "v1" }, { id: "v1" },
    ] };
    const send = replay(...deadline(), { version_id: "v3" }, history, read("Ship: Tuesday\n", "v3"));
    const { summary } = await runComparison(2, "plain PUT", send, "space");
    assert.equal(summary.result, parent === "v2" ? "superseded" : "error");
  }
  const send = replay(...deadline(), conflict("precondition_failed", 412),
    { data: [{ id: "v2", updated_from: "v1" }, { id: "v1" }] }, read(monday, "v2"));
  const { summary } = await runComparison(2, "If-Match", send, "space");
  assert.equal(summary.result, "visible conflict");
});

test("the same final plan can follow a stale or a current scheduling decision", async () => {
  const cached = await runComparison(3, "cached", replay(...deadline(), read(monday, "v2")), "space");
  const fresh = await runComparison(3, "refresh", replay(...deadline(), read(monday, "v2"), read(monday, "v2")), "space");
  assert.equal(cached.summary.result, "stale action");
  assert.equal(cached.steps.find((s) => s.action === "schedule").day, "Friday");
  assert.equal(fresh.summary.result, "current");
  assert.equal(cached.summary.requests, 5);
  assert.equal(fresh.summary.requests, 6);
  const stale = await runComparison(3, "refresh", replay(...deadline(), read(monday, "v1"), read(monday, "v2")), "space");
  assert.equal(stale.summary.result, "error");
});

const draft = friday + "Owner: unassigned\n";
const changed = monday + "Owner: unassigned\n";
const release = () => [created("v1"), read(draft, "v1"), read(draft, "v1")];

test("a stale owner edit loses the date unless it is reapplied to the updated plan", async () => {
  const plain = replay(...release(), { version_id: "v2" }, { version_id: "v3" }, read(friday + "Owner: Ada\n", "v3"));
  const lost = await runComparison(5, "plain PUT", plain, "space");
  assert.equal(lost.summary.lost, 1);
  const conditional = replay(...release(), { version_id: "v2" }, conflict("precondition_failed", 412),
    read(changed, "v2"), { version_id: "v3" }, read(monday + "Owner: Ada\n", "v3"));
  const recovered = await runComparison(5, "If-Match", conditional, "space");
  assert.equal(recovered.summary.result, "recovered");
  assert.equal(recovered.steps.find((s) => s.action === "retry").headers["if-match"], '"v2"');
});

const agent = () => Response.json({ kind: "agent", id: "agent" }, { status: 201 });
const cleanup = { id: "agent", removed: true, keys_revoked: 1 };

test("a refused proposal must remain open and the agent must be removed even on failure", async () => {
  for (const status of ["open", "rejected"]) {
    const proposal = { applied: false, proposal_id: "p", base_version_id: "v1", proposed_version_id: "draft" };
    const send = replay(agent(), {}, { token: "private" }, ...release(), Response.json(proposal, { status: 202 }),
      { version_id: "v2" }, conflict("proposal_conflict"), { status, proposed_version_id: "draft" },
      ...(status === "open" ? [read(changed, "v2")] : []), cleanup);
    const row = await runComparison(5, "proposal", send, "space");
    assert.equal(row.summary.result, status === "open" ? "visible conflict" : "error");
    assert.equal(row.steps.at(-1).method, "DELETE");
    assert.equal(row.steps.at(-1).route, "/v2/principals/agent");
    assert.equal(row.steps.at(-1).revoked, 1);
    assert.equal(row.steps.at(-1).error, undefined);
    assert.ok(!JSON.stringify(row).includes("private"));
  }
});

test("an unrelated 409 stays on the failed request when cleanup succeeds", async () => {
  const send = replay(agent(), {}, conflict("job_in_flight"), { ...cleanup, keys_revoked: 0 });
  const { steps, summary } = await runComparison(5, "proposal", send, "space");
  assert.equal(summary.result, "error");
  assert.equal(summary.conflicts, 0);
  assert.equal(steps.at(-2).error, "Unexpected refusal");
  assert.equal(steps.at(-1).error, undefined);
});

const branch = (id, seq) => Response.json({ id, base_change_seq: seq }, { status: 201 });
const merged = (path, version_id) => ({ state: "merged", merged_items: [{ path, version_id }], skipped: [] });

test("a refused branch merge must leave the date on main", async () => {
  const conflicts = [{ path: "/release-branch.md", base_version_id: "v1", main_version_id: "v2" }];
  for (const text of [changed, draft]) {
    const refused = Response.json({ error: { code: "merge_conflict", conflicts } }, { status: 409 });
    const send = replay(created("v1"), branch("owner", 1), read(draft, "v1"), read(draft, "v1"),
      { version_id: "hash" }, { version_id: "v2" }, refused, read(text, "v2"));
    const row = await runComparison(5, "branch", send, "space");
    assert.equal(row.summary.result, text === changed ? "visible conflict" : "lost edit");
  }
});

test("a second merge cannot undo the first, even when both merge receipts look right", async () => {
  for (const preserved of [true, false]) {
    const send = replay(created("a"), created("b"), branch("one", 4), branch("two", 5),
      read(friday, "a"), read(friday, "b"), read(friday, "a"), read(friday, "b"),
      { version_id: "hash1" }, { version_id: "hash2" },
      merged("/review.md", "m1"), merged("/links.md", "m2"),
      read(preserved ? friday + "- Review notes\n" : friday, "m1"), read(friday + "- Check link\n", "m2"));
    const row = await runComparison(6, "branches", send, "space");
    assert.equal(row.summary.result, preserved ? "preserved" : "lost edit");
    assert.deepEqual(row.lost, preserved ? [] : ["/review.md"]);
  }
});
