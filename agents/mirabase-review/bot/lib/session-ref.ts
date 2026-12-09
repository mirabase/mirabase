import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseGitHubRef, type GitHubRef } from "./refs.js";

/** Prefer the workspace stamp; fall back to the session continuation key. */
export async function loadGitHubRef(
  workspaceDir: string,
  continuationKey: string | null | undefined,
): Promise<GitHubRef> {
  try {
    const raw = (await readFile(join(workspaceDir, "github/ref.json"), "utf8")).trim();
    const parsed = JSON.parse(raw) as {
      owner?: string;
      repo?: string;
      number?: number;
      kind?: string;
    };
    if (
      typeof parsed.owner === "string" &&
      typeof parsed.repo === "string" &&
      typeof parsed.number === "number" &&
      (parsed.kind === "pull_request" || parsed.kind === "issue")
    ) {
      return {
        owner: parsed.owner,
        repo: parsed.repo,
        number: parsed.number,
        kind: parsed.kind,
      };
    }
  } catch {
    // Fall through to the continuation key.
  }
  const fromKey = parseGitHubRef(continuationKey);
  if (fromKey === undefined) {
    throw new Error("missing github/ref.json and no GitHub continuation key");
  }
  return fromKey;
}
