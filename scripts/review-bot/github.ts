export type Comment = {
  id: number;
  body: string | null;
  user: { login: string; type: string } | null;
  author_association?: string | undefined;
  created_at?: string;
  pull_request_url?: string;
  issue_url?: string;
};
export type Issue = {
  number: number;
  title: string;
  body: string | null;
  state: string;
  created_at?: string;
  pull_request?: object;
};
export type Pull = Issue & { draft: boolean; head: { sha: string }; changed_files: number };
export type ChangedFile = { filename: string; status: string; patch?: string; changes: number };

export class GitHub {
  readonly root: string;
  private readonly token: string;
  private readonly send: typeof fetch;

  constructor(repository: string, token: string, send: typeof fetch = fetch) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !token)
      throw new Error('Missing GitHub repository or token');
    this.root = `https://api.github.com/repos/${repository}`;
    this.token = token;
    this.send = send;
  }

  async request<T>(route: string, body?: object): Promise<T> {
    const response = await this.send(`${this.root}/${route}`, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`GitHub ${route} returned HTTP ${response.status}`);
    return (await response.json()) as T;
  }

  async list<T>(route: string, limit = Infinity): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; ; page++) {
      const items = await this.request<T[]>(`${route}${route.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      if (!Array.isArray(items)) throw new Error(`Expected a list for ${route}`);
      all.push(...items.slice(0, limit - all.length));
      if (items.length < 100 || all.length >= limit) return all;
    }
  }
}

export function id(value: unknown): number {
  const n = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) throw new Error('Invalid GitHub number');
  return n;
}

export function plain(value: unknown, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit)
    throw new Error('Invalid text in Codex result');
  return value
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[\\`*_~<>[\]()!|#]/g, '\\$&')
    .replaceAll('&', '&amp;')
    .replaceAll('://', ':\u200b//')
    .replaceAll('@', '@\u200b');
}
