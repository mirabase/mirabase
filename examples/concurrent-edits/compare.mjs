import { randomUUID } from "node:crypto";

const friday = "Ship: Friday\n";
const monday = "Ship: Monday\n";
const tuesday = "Ship: Tuesday\n";
const unassigned = "Owner: unassigned\n";
const assigned = "Owner: Ada\n";
const tag = (version) => `"${version}"`;

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

// Keep the trace limited to synthetic content and version evidence. In particular,
// neither an Authorization header nor an API key response belongs in the log.
function client(send, spaceId, steps) {
  const root = `/v2/spaces/${spaceId}`;
  async function request(actor, action, method, route, { body, headers = {}, token, conflict } = {}) {
    const step = { actor, action, method, route, body, headers };
    steps.push(step);
    const start = performance.now();
    try {
      const response = await send(route, { method, headers, body }, token);
      step.status = response.status;
      if (response.ok && ["read", "reread", "verify"].includes(action)) {
        step.text = await response.text();
        step.etag = response.headers.get("etag");
        expect(step.status === 200 && step.etag, "Missing file or ETag");
        return step;
      }
      const data = await response.json();
      if (!response.ok) {
        step.code = data.error?.code;
        step.currentVersion = data.error?.current_version_id;
        step.conflicts = data.error?.conflicts;
        const status = conflict === "precondition_failed" ? 412 : 409;
        expect(conflict && step.status === status && step.code === conflict, "Unexpected refusal");
        step.refused = true;
        return step;
      }
      if (action === "history") {
        step.versions = data.data.map(({ id, updated_from, base_version_id, stale_base }) =>
          ({ id, updated_from, base_version_id, stale_base }));
      } else if (action === "branch") {
        step.branch = data.id;
        step.base = data.base_change_seq;
        expect(step.status === 201 && step.branch && Number.isSafeInteger(step.base), "Missing branch or base");
      } else if (action === "merge") {
        step.merged = data.merged_items;
        expect(data.state === "merged" && data.skipped.length === 0, "Incomplete merge");
      } else if (action === "propose") {
        expect(step.status === 202 && data.applied === false && data.proposal_id, "Expected a proposal");
        step.proposal = data.proposal_id;
        step.base = data.base_version_id;
        step.proposed = data.proposed_version_id;
      } else if (action === "approve" || action === "review") {
        step.state = data.status;
        step.version = data.approved_version_id;
        step.proposed = data.proposed_version_id;
      } else if (action === "issue key") {
        expect(data.token, "Missing proposal key");
        return data.token;
      } else if (action === "agent") {
        expect(step.status === 201 && data.id && data.kind === "agent", "Expected a new agent");
        step.agent = data.id;
      } else if (action === "remove agent") {
        step.revoked = data.keys_revoked;
        expect(data.removed === true && route === `/v2/principals/${data.id}`, "Agent cleanup failed");
      } else if (method === "PUT" && action !== "membership") {
        step.version = data.version_id;
        step.previousVersion = data.previous_version_id;
        expect(step.version && step.status === (action === "create" ? 201 : 200), "Unexpected write receipt");
      }
      return step;
    } finally {
      step.ms = Math.round(performance.now() - start);
    }
  }

  function json(actor, action, method, route, data, conflict) {
    const headers = { "content-type": "application/json" };
    if (action === "merge") headers["idempotency-key"] = randomUUID();
    return request(actor, action, method, route, { body: JSON.stringify(data), headers, conflict });
  }

  function file(path, branch) {
    const query = new URLSearchParams({ path });
    if (branch) query.set("branch", branch);
    const route = `${root}/files?${query}`;
    return {
      read: (actor, action = "read", token) => request(actor, action, "GET", route, { token }),
      history: () => request("checker", "history", "GET", `${root}/files/versions?${query}`),
      write(actor, action, body, base, { plain, token, conflict } = {}) {
        const headers = { "content-type": "text/markdown" };
        if (!base) headers["if-none-match"] = "*";
        else if (!plain) headers["if-match"] = base.etag;
        if (token) headers.prefer = "handling=proposal";
        // Record the stale snapshot on a plain PUT without enforcing a precondition.
        const source = plain ? `&base_version_id=${encodeURIComponent(base.etag.slice(1, -1))}` : "";
        return request(actor, action, "PUT", route + source, { body, headers, token, conflict });
      },
    };
  }

  return {
    file, json, request, root,
    fail(error) {
      steps.at(-1).error = error.constructor === Error ? error.message : error.name;
      return "error";
    },
    branch: (actor, name) => json(actor, "branch", "POST", `${root}/branches`, { name }),
    merge: (actor, id) => json(actor, "merge", "POST", `${root}/branches/${id}/merge`,
      { message: `Apply ${actor}'s edit` }, "merge_conflict"),
  };
}

// A superseded deadline is traceable only when the history links the accepted versions.
async function deadline(api, mode) {
  const file = api.file(`/deadline-${mode}.md`);
  const initial = await file.write("setup", "create", friday);
  const a = await file.read("A");
  const b = await file.read("B");
  expect(a.etag === tag(initial.version) && b.etag === a.etag && a.text === friday && b.text === friday, "Different bases");
  const plain = mode === "plain PUT";
  const first = await file.write("A", "change date", monday, a, { plain });
  const second = await file.write("B", "change date", tuesday, b, { plain, conflict: "precondition_failed" });
  const { versions } = await file.history();
  const final = await file.read("checker", "verify");
  const accepted = second.code ? [first, initial] : [second, first, initial];
  expect(versions.length === accepted.length && versions.every((v, i) =>
    v.id === accepted[i].version && v.updated_from === accepted[i + 1]?.version), "Broken version chain");
  expect(final.etag === tag(accepted[0].version) && final.text === accepted[0].body, "Wrong deadline");
  if (second.code) {
    expect(second.currentVersion === first.version, "Wrong conflict version");
    return "visible conflict";
  }
  expect(plain && versions[0].stale_base && versions[0].base_version_id === initial.version, "Unmarked stale write");
  return "superseded";
}

async function schedule(api, mode, steps) {
  const file = api.file(`/schedule-${mode}.md`);
  const initial = await file.write("setup", "create", friday);
  const plan = await file.read("A");
  const base = await file.read("B");
  expect(plan.etag === tag(initial.version) && plan.text === friday && base.etag === plan.etag, "Different plans");
  const latest = await file.write("B", "change date", monday, base);
  const source = mode === "refresh" ? await file.read("A", "reread") : plan;
  // A local decision, not an extra request. Judge it against main at this step.
  const action = { actor: "A", action: "schedule", source: source.etag, day: source.text.split(": ")[1]?.trim() };
  steps.push(action);
  const stale = action.source !== tag(latest.version) || action.day !== "Monday";
  const final = await file.read("checker", "verify");
  expect(final.etag === tag(latest.version) && final.text === monday, "Wrong final plan");
  expect(!stale || mode === "cached", "Refresh still used stale facts");
  return stale ? "stale action" : "current";
}

// Only the proposal writer needs an agent identity. Removing it revokes its key,
// even if an approval or a verification read fails.
async function proposalCase(api, spaceId, lost) {
  const grant = ["knowledge:read", "knowledge:write"];
  const { agent } = await api.json("setup", "agent", "POST", "/v2/principals", {
    kind: "agent", display_name: "Release editor", grant_capabilities: grant,
  });
  try {
    await api.json("setup", "membership", "PUT", `${api.root}/members/${agent}`, { role: "editor", write_mode: "proposal" });
    const token = await api.json("setup", "issue key", "POST", "/v2/api-keys", {
      actor_id: agent, name: "Propose a release owner", grant_capabilities: grant, allowed_space_ids: [spaceId],
      expires_at: new Date(Date.now() + 600_000).toISOString(), revealable: false,
    });
    return await owner(api, "proposal", lost, token);
  } catch (error) {
    // Record the failing operation before cleanup adds its own step.
    return api.fail(error);
  } finally {
    await api.request("cleanup", "remove agent", "DELETE", `/v2/principals/${agent}`);
  }
}

function mergedVersion(receipt, path) {
  const [item] = receipt.merged;
  expect(receipt.merged.length === 1 && item.path === path && item.version_id, "Wrong merge receipt");
  return item.version_id;
}

// The same two changes in all four modes. Stage A's owner edit before B
// changes the date on main, then try to publish A's work.
async function owner(api, mode, lost, token) {
  const path = `/release-${mode}.md`;
  const main = api.file(path);
  const initial = await main.write("setup", "create", friday + unassigned);
  const branch = mode === "branch" ? await api.branch("A", "owner-a") : null;
  const draft = api.file(path, branch?.branch);
  const base = await draft.read("A", "read", token);
  const other = await main.read("B");
  expect(base.text === initial.body && other.text === initial.body && base.etag === other.etag &&
    base.etag === tag(initial.version), "Different drafts");
  const edit = (text) => text.replace(unassigned, assigned);
  const body = edit(base.text);
  if (branch) await draft.write("A", "stage", body, base);
  const proposal = token && await draft.write("A", "propose", body, base, { token });
  const date = await main.write("B", "change date", monday + unassigned, other);
  let published;
  if (proposal) {
    expect(proposal.base === initial.version && proposal.proposed, "Wrong proposal base");
    const route = `/v2/proposals/${proposal.proposal}`;
    const approval = await api.json("reviewer", "approve", "POST", `${route}/approve`, {}, "proposal_conflict");
    const review = await api.request("checker", "review", "GET", route);
    expect(review.proposed === proposal.proposed, "Wrong proposal");
    if (approval.code) {
      expect(approval.currentVersion === date.version && review.state === "open", "Unaccounted proposal");
    } else {
      expect(review.state === "approved" && review.version, "Missing approval");
      published = review.version;
    }
  } else if (branch) {
    const merge = await api.merge("A", branch.branch);
    if (merge.code) {
      expect(merge.conflicts.some((item) => item.path === path && item.main_version_id === date.version &&
        item.base_version_id === initial.version), "Wrong merge conflict");
    } else published = mergedVersion(merge, path);
  } else {
    const plain = mode === "plain PUT";
    const write = await main.write("A", "publish", body, base, { plain, conflict: "precondition_failed" });
    published = write.version;
    if (write.code && !plain) {
      const fresh = await main.read("A", "reread");
      expect(write.currentVersion === date.version && fresh.etag === tag(date.version) && fresh.text === date.body,
        "Retry did not read the date change");
      const retry = await main.write("A", "retry", edit(fresh.text), fresh);
      published = retry.version;
    } else expect(plain, "Missing conditional conflict");
  }
  const final = await main.read("checker", "verify");
  const lines = final.text.split("\n");
  if (!lines.includes(monday.trim())) lost.push(monday.trim());
  if (published && !lines.includes(assigned.trim())) lost.push(assigned.trim());
  if (mode === "plain PUT" && lost.length) {
    expect(published && final.text === body && final.etag === tag(published), "Unexpected overwrite");
  }
  if (lost.length) return "lost edit";
  expect(final.etag === tag(published ?? date.version), "Wrong final version");
  if (!published) {
    expect(final.text === date.body, "Refusal changed main");
    return "visible conflict";
  }
  expect(final.text === monday + assigned, "Missing or duplicated edit");
  return mode === "If-Match" ? "recovered" : "preserved";
}

async function separateFiles(api, seed, lost) {
  const changes = [
    { actor: "A", path: "/review.md", line: "- Review notes\n" },
    { actor: "B", path: "/links.md", line: "- Check link\n" },
  ];
  if (seed % 2) changes.reverse();
  for (const change of changes) {
    const initial = await api.file(change.path).write("setup", "create", friday);
    change.original = initial.version;
  }
  // Indexing can advance the Space sequence without changing either file.
  // Check both versions on both branches before staging any edits.
  for (const change of changes) {
    const { branch } = await api.branch(change.actor, `files-${change.actor.toLowerCase()}`);
    change.branch = branch;
  }
  for (const change of changes) {
    for (const file of changes) {
      const snapshot = await api.file(file.path, change.branch).read(change.actor);
      expect(snapshot.text === friday && snapshot.etag === tag(file.original), "Unexpected branch snapshot");
      if (file === change) change.snapshot = snapshot;
    }
  }
  for (const { actor, path, branch, snapshot, line } of changes) {
    await api.file(path, branch).write(actor, "stage", snapshot.text + line, snapshot);
  }
  for (const change of changes) {
    const merge = await api.merge(change.actor, change.branch);
    if (merge.code) {
      expect(merge.conflicts.some((item) => item.path === change.path), "Wrong conflict path");
    } else change.version = mergedVersion(merge, change.path);
  }
  for (const change of changes) {
    change.final = await api.file(change.path).read("checker", "verify");
    if (change.version && !change.final.text.split("\n").includes(change.line.trim())) lost.push(change.path);
  }
  if (lost.length) return "lost edit";
  for (const { final, version, original, line } of changes) {
    expect(final.etag === tag(version ?? original) && final.text === friday + (version ? line : ""),
      "Unexpected content or version after merge");
  }
  return changes.every((change) => change.version) ? "preserved" : "visible conflict";
}

export async function runComparison(scenario, mode, send, spaceId, seed = 0) {
  const steps = [];
  const lost = [];
  const api = client(send, spaceId, steps);
  const start = performance.now();
  let result;
  try {
    if (scenario === 2) result = await deadline(api, mode);
    if (scenario === 3) result = await schedule(api, mode, steps);
    if (scenario === 5) result = mode === "proposal" ? await proposalCase(api, spaceId, lost) : await owner(api, mode, lost);
    if (scenario === 6) result = await separateFiles(api, seed, lost);
  } catch (error) {
    result = api.fail(error);
  }
  const summary = {
    scenario, mode, result, lost: result === "error" ? null : lost.length,
    conflicts: steps.filter((step) => step.refused).length,
    retries: steps.filter((step) => step.action === "retry").length,
    requests: steps.filter((step) => step.method).length, llmTokens: 0, ms: Math.round(performance.now() - start),
  };
  return { summary, lost, steps };
}

export async function compare(send, spaceId, seed) {
  const rows = [];
  for (const [scenario, modes] of [
    [2, ["plain PUT", "If-Match"]],
    [3, ["cached", "refresh"]],
    [5, ["plain PUT", "If-Match", "branch", "proposal"]],
    [6, ["branches"]],
  ]) {
    for (const mode of modes) rows.push(await runComparison(scenario, mode, send, spaceId, seed));
  }
  return rows;
}
