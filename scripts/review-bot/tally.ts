import { type Comment, GitHub } from './github.ts';

export function isTally(body: string | null, slug: string): boolean {
  const command = (body ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\t ]+/g, ' ');
  return [
    '/tally',
    '@bot tally',
    `@${slug.toLowerCase()} tally`,
    `@${slug.toLowerCase()}[bot] tally`,
  ].includes(command);
}

/** Only people with write access may ask for a tally: each command costs a run and posts a comment. */
export function maySummon(comment: Comment): boolean {
  return ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(comment.author_association ?? '');
}

export function fromApp(comment: Comment, slug: string): boolean {
  return comment.user?.type === 'Bot' && comment.user.login.toLowerCase() === `${slug.toLowerCase()}[bot]`;
}

export async function tally(api: GitHub, number: number, timeline: Comment[], slug: string): Promise<string> {
  const [reviews, inline] = await Promise.all([
    api.list<{ state: string }>(`pulls/${number}/reviews`),
    api.list<Comment>(`pulls/${number}/comments`),
  ]);
  const discussion = (c: Comment) => !fromApp(c, slug) && !isTally(c.body, slug);
  return [
    `- Submitted reviews: **${reviews.filter((r) => r.state !== 'PENDING').length}**`,
    `- Inline review comments: **${inline.filter(discussion).length}**`,
    `- Timeline comments: **${timeline.filter(discussion).length}**`,
  ].join('\n');
}
