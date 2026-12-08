#!/usr/bin/env python3
"""Point the relative links of a package README at the release tag on the repository. Standard library only.

  absolute-readme-links.py <package folder> <README to rewrite> <version>

npm and PyPI show a package's README without the repository around it, so `../../README.md#develop` or
`examples/memory_graph.py` lead nowhere there. Each relative link of the README (a copy, staged for packing) becomes
<repository>/blob/v<version>/<path>, or tree/ for a folder, with the path resolved against the package folder in the
checkout. A link whose target is not in the checkout stops the build: it would be dead on the release tag too. The
repository is the package's own: `repository.url` in package.json, or `Repository` under [project.urls] in
pyproject.toml. Run it from the root of the checkout; the README in the checkout keeps its relative links (GitHub
resolves those).

Rewritten: inline links, with or without a title (`[x](path "title")`), and link reference definitions
(`[x]: path`). Left alone: fenced code blocks. Refused, so that nothing relative is published unnoticed: a relative
image (a blob/ address is a page, not the image) and a relative `src=` or `href=` of inline HTML; write those with
an absolute address.
"""

from __future__ import annotations

import json
import os
import posixpath
import re
import sys
import tomllib

# A target with no scheme (`https:`, `mailto:`) that is not an anchor of the same page.
RELATIVE = r"(?![a-z][a-z0-9+.-]*:|#)"
# `](target)` or `](target "title")`.
RELATIVE_LINK = re.compile(rf"(\]\(){RELATIVE}([^)\s]+)((?:\s+\"[^\"]*\")?\))", re.IGNORECASE)
# `[name]: target`, a link reference definition.
RELATIVE_DEFINITION = re.compile(rf"^( {{0,3}}\[[^\]]+\]:[ \t]*){RELATIVE}(\S+)", re.IGNORECASE | re.MULTILINE)
# What cannot be made absolute this way: a relative image, and a relative `src=` or `href=` of inline HTML.
UNREWRITABLE = re.compile(
    rf"!\[[^\]]*\]\({RELATIVE}|\b(?:src|href)\s*=\s*[\"']?(?![\"']|[a-z][a-z0-9+.-]*:|#|//)", re.IGNORECASE
)
# The opening line of a fenced code block: three or more backticks or tildes.
FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})")


def fail(message: str) -> None:
    print(f"absolute-readme-links: {message}", file=sys.stderr)
    sys.exit(1)


def repository_of(package: str) -> str:
    """The https address of the repository the package says it comes from, without `git+` and `.git`."""
    manifest = os.path.join(package, "package.json")
    if os.path.isfile(manifest):
        with open(manifest, encoding="utf-8") as handle:
            repository = json.load(handle).get("repository", "")
        url = repository.get("url", "") if isinstance(repository, dict) else repository
        url = re.sub(r"\.git$", "", re.sub(r"^git\+", "", url))
    else:
        with open(os.path.join(package, "pyproject.toml"), "rb") as handle:
            url = tomllib.load(handle).get("project", {}).get("urls", {}).get("Repository", "")
    url = url.rstrip("/")
    if not url.startswith("https://"):
        fail(f"{package} names no https repository (package.json repository.url, or Repository under [project.urls])")
    return url


def pieces(text: str) -> list[tuple[bool, str]]:
    """The text cut into (is fenced code, piece), in order; joined again they give the text back."""
    result: list[tuple[bool, str]] = []
    current: list[str] = []
    fence = ""
    for line in text.splitlines(keepends=True):
        if not fence and (opened := FENCE.match(line)):
            result.append((False, "".join(current)))
            current, fence = [line], opened.group(1)
            continue
        current.append(line)
        # The closing line: the same character, at least as many, and nothing else.
        if fence and re.fullmatch(rf" {{0,3}}{re.escape(fence[0])}{{{len(fence)},}}\s*", line):
            result.append((True, "".join(current)))
            current, fence = [], ""
    result.append((bool(fence), "".join(current)))
    return result


def rewrite(text: str, package: str, repository: str, version: str) -> str:
    def absolute(link: str) -> str:
        link, _, fragment = link.partition("#")
        path = posixpath.normpath(posixpath.join(package, link))
        if path.startswith("../") or not os.path.exists(path):
            fail(f"{package}/README.md links to {link}, which is not in the checkout")
        kind = "tree" if os.path.isdir(path) else "blob"
        return f"{repository}/{kind}/v{version}/{path}{'#' + fragment if fragment else ''}"

    def prose(piece: str) -> str:
        if refused := UNREWRITABLE.search(piece):
            line = piece[: refused.start()].count("\n")
            fail(f"{package}/README.md: {piece.splitlines()[line].strip()!r} cannot be made absolute; use an https address")
        piece = RELATIVE_LINK.sub(lambda m: f"{m.group(1)}{absolute(m.group(2))}{m.group(3)}", piece)
        return RELATIVE_DEFINITION.sub(lambda m: f"{m.group(1)}{absolute(m.group(2))}", piece)

    return "".join(piece if code else prose(piece) for code, piece in pieces(text))


def main() -> None:
    if len(sys.argv) != 4:
        fail("usage: absolute-readme-links.py <package folder> <README to rewrite> <version>")
    package, readme, version = posixpath.normpath(sys.argv[1]), sys.argv[2], sys.argv[3]
    with open(readme, encoding="utf-8") as handle:
        text = handle.read()
    with open(readme, "w", encoding="utf-8") as handle:
        handle.write(rewrite(text, package, repository_of(package), version))


if __name__ == "__main__":
    main()
