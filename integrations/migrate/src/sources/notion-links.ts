import { posix } from "node:path";

/** Resolve against the old tree and relativize against the new one. Never guess from a title or id. */
export function rewriteLinks(text: string, source: string, paths: ReadonlyMap<string, string>): string {
  const from = paths.get(source);
  if (from === undefined) return text;
  const directory = posix.dirname(from);

  function rewrite(href: string): string {
    const end = href.search(/[?#]/u);
    const file = end < 0 ? href : href.slice(0, end);
    let decoded: string;
    try {
      decoded = decodeURIComponent(file);
    } catch {
      return href;
    }
    if (!decoded || /^(?:\/|[a-z][a-z0-9+.-]*:)/iu.test(decoded)) return href;
    const target = paths.get(posix.join(posix.dirname(source), decoded));
    if (target === undefined) return href;
    const relative = posix.relative(directory, target);
    const encoded = relative.split("/").map(encodeURIComponent).join("/").replaceAll("(", "%28").replaceAll(")", "%29");
    return encoded + href.slice(file.length);
  }

  // Preserve any title, angle brackets and surrounding whitespace.
  function destination(raw: string): string {
    const value = raw.trim();
    const file = value.startsWith("<") ? /^<([^>]+)>/u.exec(value)?.[1] : value.replace(/\s(?:"[^"]*"|'[^']*')$/u, "").trimEnd();
    if (!file) return raw;
    return raw.replace(file, () => rewrite(file));
  }

  // Match escaped characters and backtick runs before Markdown links. A title can contain parentheses.
  const inline = /\\.|`+|(!?\[(?:[^[\]\\]|\[[^[\]]*\]|\\.)*\]\()((?:[^()\\]|\([^()]*\)|\\.)*)\)/gu;
  let fence: string | undefined;
  return text.replace(/[^\r\n]+/gu, (line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence !== undefined) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = undefined;
      return line;
    }
    if (marker !== undefined) {
      fence = marker;
      return line;
    }
    const definition = /^( {0,3}\[[^\]]+\]:)(.*)$/u.exec(line);
    if (definition) return definition[1] + destination(definition[2] ?? "");
    let ticks: string | undefined;
    return line.replace(inline, (match: string, start?: string, raw?: string) => {
      if (match.startsWith("`")) {
        if (ticks === undefined) ticks = match;
        else if (ticks === match) ticks = undefined;
      }
      if (ticks !== undefined || start === undefined || start.startsWith("!") || raw === undefined) return match;
      return start + destination(raw) + ")";
    });
  });
}
