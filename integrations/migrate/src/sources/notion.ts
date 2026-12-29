/** Notion names a page and the folder of its children with the same title and id. */
import { posix } from "node:path";
import { type Bundle, entryBase, hiddenFolderOf, textOf } from "../inputs.js";
import { fileItem, finish, pathKey, type Plan, SkipLog } from "../plan.js";
import { rewriteLinks } from "./notion-links.js";

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const ID = / ([a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(_all)?$/iu;
const EXTENSION = /\.(?:md|csv)$/iu;

export function isNotionPage(name: string): boolean {
  const base = entryBase(name);
  return EXTENSION.test(base) && ID.test(base.replace(EXTENSION, ""));
}

interface Page {
  readonly name: string;
  readonly text: string;
  readonly database: boolean;
}

interface Node {
  readonly id: string;
  readonly title: string;
  readonly pages: Page[];
  readonly children: Map<string, Node>;
}

function node(stem: string): Node {
  const match = ID.exec(stem);
  const id = match?.[1]?.replaceAll("-", "").toLowerCase() ?? "";
  const raw = stem.slice(0, match?.index).normalize("NFKC");
  // Leave space for the extension and a collision suffix, even with multibyte names.
  const clean = raw.replace(/[^\p{L}\p{M}\p{N} ._()-]+/gu, "-").trim();
  let title = "";
  for (const char of clean) {
    if (Buffer.byteLength(title + char) > 232) break;
    title += char;
  }
  title = title.trim().replace(/^\.+$/u, "") || "Untitled";
  if (match?.[2]) title += " (all)";
  return { id, title, children: new Map(), pages: [] };
}

/** Allocate a page and its child folder together, before touching any links. */
function pagePaths(pages: Page[], skipped: SkipLog): Map<string, string> {
  const root = node("");
  for (const page of pages) {
    let parent = root;
    for (const stem of page.name.replace(EXTENSION, "").split("/")) {
      let child = parent.children.get(stem);
      if (child === undefined) {
        child = node(stem);
        parent.children.set(stem, child);
      }
      parent = child;
    }
    parent.pages.push(page);
  }

  const paths = new Map<string, string>();
  function visit(parent: Node, prefix: string): void {
    // Ties keep the sorted source name. Reserve literal names such as "Plan (2)" first.
    const children = [...parent.children.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const reserved = new Set(children.map((child) => pathKey(child.title)));
    const used = new Set<string>();
    const next = new Map<string, number>();
    for (const child of children) {
      const key = pathKey(child.title);
      // A database and a Markdown page can both claim the same stem.
      for (let i = 0; i < Math.max(1, child.pages.length); i += 1) {
        let number = next.get(key) ?? 1;
        let name = child.title;
        let candidate = key;
        while (used.has(candidate) || used.has(candidate + ".md") || (number > 1 && reserved.has(candidate))) {
          number += 1;
          name = `${child.title} (${number})`;
          candidate = pathKey(name);
        }
        next.set(key, number);
        used.add(candidate);
        used.add(candidate + ".md");
        const path = prefix + "/" + name;
        const page = child.pages[i];
        if (page !== undefined) {
          if (Buffer.byteLength(path + ".md") > 4096) skipped.add("long_path");
          else paths.set(page.name, path + ".md");
        }
        if (i === 0 && child.children.size > 0) visit(child, path);
      }
    }
  }
  visit(root, "/imports/notion");
  return paths;
}

/** Parse complete fields, including doubled quotes and quoted newlines. Never silently drop a malformed row. */
function databaseTable(text: string): string | undefined {
  const csv = text.replace(/\r\n?/gu, "\n");
  const input = csv.endsWith("\n") ? csv : csv + "\n";
  const field = /(?:"((?:[^"]|"")*)"|([^",\n]*))([,\n])/uy;
  const lines: string[] = [];
  let width = 0;
  let row: string[] = [];
  while (field.lastIndex < input.length) {
    if (row.length === 0 && input[field.lastIndex] === "\n") {
      field.lastIndex += 1;
      continue;
    }
    const match = field.exec(input);
    if (match === null) return undefined;
    const value = match[1]?.replaceAll('""', '"') ?? match[2] ?? "";
    row.push(value.replaceAll("\\", "\\\\").replaceAll("|", "\\|").replaceAll("<", "&lt;").replaceAll("\n", "<br>"));
    if (match[3] === ",") continue;
    if (width && row.length !== width) return undefined;
    lines.push("| " + row.join(" | ") + " |");
    if (!width) {
      width = row.length;
      lines.push("|" + " --- |".repeat(width));
    }
    row = [];
  }
  return lines.join("\n") + "\n";
}

export function planNotion(bundle: Bundle): Plan {
  const skipped = new SkipLog();
  const hidden = new Set(bundle.hiddenFolders?.() ?? []);
  const pages: Page[] = [];
  const seen = new Set<string>();
  for (const entry of bundle.names().sort()) {
    const folder = hiddenFolderOf(entry);
    if (folder !== undefined) {
      hidden.add(folder);
      continue;
    }
    if (!isNotionPage(entry)) {
      skipped.add("attachment");
      continue;
    }
    const name = posix.normalize(entry);
    if (name.split("/").length > 62) {
      skipped.add("long_path");
      continue;
    }
    if ((bundle.size(entry) ?? 0) > MAX_FILE_BYTES) {
      skipped.add("too_large");
      continue;
    }
    const raw = textOf(bundle.read(entry, MAX_FILE_BYTES));
    if (raw === undefined || raw.trim() === "") {
      skipped.add(raw === undefined ? "not_text" : "empty");
      continue;
    }
    const database = /\.csv$/iu.test(name);
    const text = database ? databaseTable(raw) : raw;
    if (text === undefined) {
      skipped.add("invalid_csv");
      continue;
    }
    if (seen.has(name)) throw new Error(`Ambiguous Notion export: multiple entries for ${name}.`);
    seen.add(name);
    pages.push({ name, text, database });
  }
  skipped.add("hidden_folder", hidden.size);
  const paths = pagePaths(pages, skipped);
  const items = [];
  for (const page of pages) {
    const path = paths.get(page.name);
    if (path === undefined) continue;
    const text = page.database ? page.text : rewriteLinks(page.text, page.name, paths);
    items.push(fileItem("notion", path, text, { sourceId: page.name }));
  }
  return finish("notion", items, skipped, []);
}
