import { type ChangedFile, type Pull, plain } from './github.ts';
import { cc } from './maintainers.ts';

export function reviewInput(pr: Pull, files: ChangedFile[], budget = 70_000) {
  const patches: { file: string; patch: string }[] = [];
  for (const file of files) {
    if (!file.patch || file.patch.length > budget) continue;
    const suppliedChanges = file.patch
      .split('\n')
      .filter((line) => line.startsWith('+') || line.startsWith('-')).length;
    if (suppliedChanges < file.changes) continue;
    patches.push({ file: file.filename, patch: file.patch });
    budget -= file.patch.length;
  }
  return {
    task: 'review the pull request',
    title: pr.title,
    body: (pr.body ?? '').slice(0, 4_000),
    head: pr.head.sha,
    patches,
    total: pr.changed_files,
    omitted: pr.changed_files - patches.length,
  };
}
export type ReviewInput = ReturnType<typeof reviewInput>;

export function reviewComment(result: Record<string, unknown>, input: ReviewInput, counts: string): string {
  if (!Array.isArray(result.findings) || result.findings.length > 12)
    throw new Error('Invalid findings list');
  const findings = result.findings.map((finding) => {
    if (
      !finding ||
      !['P0', 'P1', 'P2', 'P3'].includes(finding.severity) ||
      !input.patches.some((p) => p.file === finding.file) ||
      !Number.isSafeInteger(finding.line) ||
      finding.line < 1
    )
      throw new Error('Invalid finding location or priority');
    return `- **${finding.severity}** ${plain(finding.file, 1024)}:${finding.line} — ${plain(finding.explanation, 900)}`;
  });
  const coverage = `Reviewed ${input.patches.length}/${input.total} file patches at \`${input.head.slice(0, 12)}\`.`;
  const verdict = findings.length
    ? findings.join('\n')
    : input.omitted
      ? 'No findings in the supplied patches.'
      : 'No findings.';
  return [
    '## PR review',
    coverage,
    plain(result.summary, 700),
    verdict,
    '### Existing review activity',
    counts,
    cc,
  ].join('\n\n');
}
