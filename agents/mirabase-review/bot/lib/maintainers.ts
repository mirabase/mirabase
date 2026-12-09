/** People to @-mention on triage and review summaries. */
export const MAINTAINERS = ["wanikua"] as const;

export function mentionLine(): string {
  return MAINTAINERS.map((login) => `@${login}`).join(" ");
}
