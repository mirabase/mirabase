export const REPOS: readonly string[] = ["mirabase/mirabase"];

export function watches(fullName: string): boolean {
  return REPOS.some((repo) => repo.toLowerCase() === fullName.toLowerCase());
}
