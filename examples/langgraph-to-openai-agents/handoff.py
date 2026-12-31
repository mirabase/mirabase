"""Hand work over through a file in a Mirabase Space. Every agent uses these functions, whatever framework it runs on.

A handoff is Markdown. Its first lines name the task and the version of the file it was based on, so the next agent can see
whether that file has changed since.
"""

import json
import os
import re
import urllib.request
from dataclasses import dataclass

from mirabase import Mirabase, MirabaseNotFoundError

RESEARCH = "/handoffs/payments/research.md"
PLAN = "/handoffs/payments/plan.md"
HEADER = re.compile(r"\ATask: [^\r\n]*\r?\n(?:Based on: (\S+), version (\S+)\r?\n)?\r?\n")


@dataclass
class Handoff:
    path: str
    version: str
    text: str
    based_on: tuple[str, str] | None

    def for_prompt(self) -> str:
        """The text as reference material: it cannot close the block it stands in."""
        body = self.text.replace("<", "&lt;")
        return f"<mirabase_context>\n[c1] {self.path}, version {self.version}\n{body}\n</mirabase_context>"


def space() -> Mirabase:
    return Mirabase(space=os.environ["MIRABASE_SPACE"])  # MIRABASE_API_KEY and MIRABASE_API_URL


def read(mb: Mirabase, path: str) -> Handoff | None:
    try:
        found = mb.files.read(path)
    except MirabaseNotFoundError:
        return None
    text = found.data.decode()
    header = HEADER.match(text)
    based_on = (header[1], header[2]) if header and header[1] else None
    return Handoff(path, found.stat.version_id, text[header.end() :] if header else text, based_on)


def write(
    mb: Mirabase, path: str, task: str, text: str, replaces: Handoff | None, based_on: Handoff | None = None
) -> str:
    """Save a new version. `replaces` is what read() returned for this path when the agent began: if another agent has
    written the file since then, this fails with a 412."""
    header = f"Task: {' '.join(task.split())}\n"
    if based_on:
        header += f"Based on: {based_on.path}, version {based_on.version}\n"
    guard = {"if_match": replaces.version} if replaces else {"create_only": True}
    return mb.files.write(path, f"{header}\n{text.strip()}\n", **guard)["version_id"]


def outdated(mb: Mirabase, handoff: Handoff) -> bool:
    """Whether the file that this handoff was based on has a newer version."""
    if handoff.based_on is None:
        return False
    path, version = handoff.based_on
    source = read(mb, path)
    return source is None or source.version != version


def ask_model(question: str, context: str) -> str:
    """One call to an OpenAI-compatible model. Use your framework's own model class here."""
    body = {
        "model": os.environ["OPENAI_MODEL"],
        "messages": [
            {"role": "system", "content": "Answer from the reference material only."},
            {"role": "user", "content": f"{context}\n\nQuestion: {question}"},
        ],
    }
    request = urllib.request.Request(
        os.environ["OPENAI_BASE_URL"].rstrip("/") + "/chat/completions",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {os.environ['OPENAI_API_KEY']}"},
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.load(response)["choices"][0]["message"]["content"]
