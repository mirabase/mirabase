"""Citation ids name their source: ``f1`` a passage of a file, ``k1`` knowledge, ``m1`` a memory. A service answers with
them only when asked (``Prefer: citations=source``); one that does not know the preference ignores it and answers with
``c1``, ``c2``, .... Code here takes either: an id is what the response says it is."""

from __future__ import annotations

import json
import re
from typing import Any, Mapping, Sequence

_SOURCE_CITATIONS = "citations=source"
_CHOSEN = re.compile(r"(?:^|[,;])\s*citations\s*=", re.IGNORECASE)


def prefer_source_citations(headers: Mapping[str, str]) -> dict[str, str]:
    """The headers of a retrieval call. A caller's own ``Prefer`` is kept; its own ``citations=`` wins."""
    rest: dict[str, str] = {}
    preferences: list[str] = []
    for name, value in headers.items():
        if name.strip().lower() == "prefer":
            preferences.append(value)
        else:
            rest[name] = value
    if not any(_CHOSEN.search(value) for value in preferences):
        preferences.append(_SOURCE_CITATIONS)
    rest["Prefer"] = ", ".join(preferences)
    return rest


def citation_labels(pack: Mapping[str, Any], asked: str = "") -> tuple[str, ...]:
    """Every label a model may cite from a pack: its items, and the memory lines, which have a label in the text but no
    item. They are ``m1``, ``m2``, ... through the memory view and the memories for the task; a service that answers
    with ``c1`` labels the latter ``t1``, ``t2``, ....

    No item has a label that the stored text or the task says in brackets itself; the service sees to that. The memory
    lines are numbered by position, so theirs is left out here when that text, or ``asked``, says it: ``[m2]`` is then a
    unit."""
    view_lines = (pack.get("memory_view") or {}).get("sections") or []
    task_lines = (pack.get("memory_for_task") or {}).get("sections") or []
    view, for_task = len(view_lines), len(task_lines)
    said = json.dumps([pack.get("items") or [], view_lines, task_lines, asked], ensure_ascii=False, default=str)
    quoted = {mark for found in _MARK.findall(said) for mark in _MARK_ID.findall(found)}
    items = [mark for item in pack.get("items") or [] if isinstance(mark := item.get("citation_id"), str)]
    lines = [f"m{index + 1}" for index in range(view + for_task)] + [f"t{index + 1}" for index in range(for_task)]
    return tuple(dict.fromkeys([*items, *(line for line in lines if line not in quoted)]))


# ``t`` is a memory for the task, and ``c`` any source, from a service that does not name sources.
# The spaces before a mark are removed with it ("Friday [f1]." becomes "Friday."); nothing else changes.
# The spaces are matched from the start of a whitespace run (``(?<![ \t])``): otherwise a long run with no mark after it
# is rescanned to its end from every position, which is quadratic.
_MARK = re.compile(r"\[\s*[cfkmtx][0-9]+(?:\s*[,;]\s*[cfkmtx][0-9]+)*\s*\]")
_MARKS = re.compile(rf"(?<![ \t])[ \t]*(?<![\w\]])((?:{_MARK.pattern})+)")
_MARK_ID = re.compile(r"[cfkmtx][0-9]+")


def without_citation_marks(text: str, citation_ids: Sequence[str]) -> str:
    """Remove the pack's citation marks (``[f1]``, ``[k1, m2]``, ``[c1]``) from text that is about to be stored.

    The first line of the context asks the model to cite by these labels, so replies carry them. A mark means something
    only within its pack: when the stored text is retrieved later, its ``[f1]`` would collide with the ``[f1]`` of the
    new pack. Only marks that exist in this pack are removed, and one that directly follows a letter or digit
    (``row[f1]``) is left alone."""
    if not citation_ids:
        return text
    known = set(citation_ids)
    return _MARKS.sub(lambda match: "" if all(mark in known for mark in _MARK_ID.findall(match.group(1))) else match.group(0), text)
