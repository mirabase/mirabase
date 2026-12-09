/** Recover owner/repo#N from a GitHub session continuation key. */
export type GitHubRef = {
  owner: string;
  repo: string;
  number: number;
  kind: "pull_request" | "issue";
};

const KEY =
  /^(?:cont:)?github-(pr|issue):([^/#\s]+)\/([^#\s]+)#(\d+)(?:@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)?$/i;

export function parseGitHubRef(key: string | null | undefined): GitHubRef | undefined {
  if (key === undefined || key === null || key === "") {
    return undefined;
  }
  const match = KEY.exec(key);
  if (match === null) {
    return undefined;
  }
  return {
    kind: match[1].toLowerCase() === "pr" ? "pull_request" : "issue",
    owner: match[2],
    repo: match[3],
    number: Number(match[4]),
  };
}
