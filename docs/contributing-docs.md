# Writing documentation

Some pages under `docs/` are also published at [mirabase.io/developers](https://mirabase.io/developers). This
repository is their only source: the site copies them at a release and draws the same blocks with its own components.
Edit the file here; do not expect a second copy anywhere.

A page is published when its front matter has `site:`. Every other page is read on GitHub only.

```text
---
site: quickstart
description: "One sentence for search results and link previews."
---

# 5-minute quickstart
```

`site` is the page's address on the site (`mirabase.io/developers/quickstart`). The title is the `#` heading.

## Languages

English is `docs/<page>.md`. Chinese is `docs/zh-CN/<page>.md`, with the same `site` and the same blocks in the same
order: a heading for a heading, a table for a table, a code group for a code group. Headings in the Chinese file take
their ids from the English file, by position, so links work in both.

## What a published page may contain

A published page uses a subset of GitHub Markdown, so it reads correctly in both places. The check refuses anything
else.

| Block | How to write it |
|---|---|
| Section | `## Heading`. Its id is GitHub's (`## Next steps` is `#next-steps`). For another id, put `<a id="next"></a>` on the line before. |
| Subsection | `### Heading`, same rule |
| Paragraph, list | Plain Markdown. Inline: code spans, bold and links. Lists are one level deep. |
| Code | A fenced block. Several fences after `<!-- code: Label -->` become one group with a tab per language. A fence's `title="curl"` names its tab. |
| Table | A Markdown table after `<!-- table: Label -->`. Options: `nowrap=0,2` (columns that do not wrap), `break=1` (columns whose code may break), `anchors=a,b` (an id per row). |
| Note | `> [!NOTE]` or `> [!WARNING]`, then the text on `> ` lines |
| Diagram | A `mermaid` fence after `<!-- diagram: Label -->`: `flowchart TB` with one `subgraph` per column. Nodes marked `:::code` are shown as code. |

## Parts that differ between Mirabase Cloud and a self-hosted engine

Most of a page is the same for both. Where the address, sign-in and keys, model setup or limits differ, write both
sides in a switch:

```text
<!-- switch:hosted -->
**Hosted (Mirabase Cloud)**

Create an API key in the console.

<!-- switch:self-hosted -->
**Self-hosted**

Load the root key from the starter.

<!-- /switch -->
```

GitHub shows the two sides one after the other, each under its bold label. The site shows one side and a switch, and
remembers the reader's choice on every page. Rules: hosted first; each side starts with its bold label; no `##`
heading inside a switch, and no switch inside a switch. Keep a switch small: text that is the same on both sides
belongs outside it.

## Links

- To a file in this repository: a relative link (`configuration.md#limits`; from `docs/zh-CN/`,
  `../configuration.md#limits`). When the target is also published, the site links to its own page; otherwise it
  links to the file on GitHub.
- To a page that exists only on the site (the API reference, billing): the full address,
  `https://mirabase.io/developers/files#patch`, and `https://mirabase.io/zh/developers/files#patch` in the Chinese
  file.

## Check

```bash
node scripts/docs/check.mjs
```

It reads every published page, compares the two languages, and follows every relative link and its heading. CI runs
the same check. `--list` prints the pages and their addresses.

```bash
node scripts/docs/check-links.mjs
```

It covers every Markdown file, the READMEs included: each relative link, and each full address of a file on `main` of
this repository, written as a link or as plain text, must lead to a file and a heading that exist. It skips code. Run it
after moving or renaming a file. It does not read other kinds of files and cannot see links from other sites, and GitHub
does not redirect a moved file, so search for the old address before a move.
