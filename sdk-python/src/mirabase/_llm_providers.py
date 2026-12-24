"""Everything that knows the fields of the model APIs: finding the opening message of each turn in a request, placing
context in a request, and reading text from replies and stream events. The memory layer in `_llm.py` knows none of
them."""

from __future__ import annotations

import copy
import hashlib
import re
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Sequence


def get(value: Any, key: str) -> Any:
    """Read `key` from a message or reply, which may be a dict or a provider SDK object (callers put the previous reply
    object straight back into messages)."""
    if isinstance(value, Mapping):
        return value.get(key)
    return getattr(value, key, None)


def sequence(value: Any) -> list[Any]:
    return list(value) if isinstance(value, (list, tuple)) else []


def _text_of(content: Any) -> str:
    if isinstance(content, str):
        return content
    return "\n".join(
        text
        for part in sequence(content)
        if get(part, "type") in ("text", "input_text") and isinstance(text := get(part, "text"), str)
    )


def _fingerprint(text: str) -> str:
    """A short fingerprint of a text. Turns are identified by it rather than by the text: a long document pasted by the
    user should not be kept a second time in the wrapper."""
    return f"{len(text)}.{hashlib.blake2b(text.encode('utf-8', 'surrogatepass'), digest_size=8).hexdigest()}"


@dataclass(frozen=True)
class Turn:
    """The opening message of one turn of the user's, and whether other messages (tool results, intermediate assistant
    replies) already follow it."""

    # None when the opening message has no text (an image only) or there is no user message.
    user_text: str | None
    # True when messages follow the opening one: a call whose last turn is continued is a step of a tool loop.
    continued: bool
    # Tells this turn from the others of its conversation: what its opening message says, and what the opening messages
    # before it say. Its own text alone cannot tell apart two consecutive turns that both say "ok": the second turn's
    # tool loop would be taken for a continuation of the first.
    id: str
    # Where the opening message sits in the request.
    index: int = -1
    # A fingerprint of what the opening message says, on its own.
    text: str = ""
    # A fingerprint of the message right after it, None while nothing follows. After a caller dropped the start of the
    # history, a "yes" can stand where another "yes" stood: what was answered to it tells them apart.
    after: str | None = None


NO_TURN = Turn(None, False, "")


def _opens_a_turn(message: Any) -> bool:
    if get(message, "role") != "user":
        return False
    # Anthropic sends tool results as `user` messages too: one made only of `tool_result` blocks opens no turn.
    blocks = sequence(get(message, "content"))
    return not (blocks and all(get(block, "type") == "tool_result" for block in blocks))


def _after(messages: Sequence[Any], index: int) -> str | None:
    if index + 1 >= len(messages):
        return None
    message = messages[index + 1]
    calls = [get(call, "id") for call in sequence(get(message, "tool_calls"))]
    calls += [get(block, "id") for block in sequence(get(message, "content")) if get(block, "type") == "tool_use"]
    return _fingerprint("\x00".join(map(str, [get(message, "role"), _text_of(get(message, "content")), *calls])))


# Content parts only the Responses form of a message has, where a text part is called `input_text`. `input_audio` is not
# one of them: Chat Completions has it too, next to `text` parts.
_RESPONSES_PARTS = ("input_text", "input_image", "input_file")


class Provider:
    # Whether a message given as a string is sent as a list of text blocks once a block of context is added to it.
    splits_strings = False

    def turns(self, request: dict[str, Any]) -> list[Turn]:
        """Every turn of the conversation in this request, oldest first. The last one is the turn being answered."""
        messages = sequence(request.get("messages"))
        found: list[Turn] = []
        so_far = ""
        for index, message in enumerate(messages):
            if _opens_a_turn(message):
                text = _text_of(get(message, "content")).strip()
                own = _fingerprint(text)
                so_far = _fingerprint(f"{so_far}\x00{own}")
                found.append(Turn(text or None, index < len(messages) - 1, so_far, index, own, _after(messages, index)))
        return found

    def _with_block(self, message: Any, block: str) -> Any:
        """A copy of a user message with `block` at its end. The caller's message, and the list in it, stay as they
        are."""
        content = get(message, "content")
        longer: Any
        if isinstance(content, str):
            parts = [{"type": "text", "text": content}, {"type": "text", "text": block}]
            longer = parts if self.splits_strings else f"{content}\n\n{block}"
        elif isinstance(content, (list, tuple)):
            responses = any(get(part, "type") in _RESPONSES_PARTS for part in content)
            longer = [*content, {"type": "input_text" if responses else "text", "text": block}]
        else:
            return message
        if isinstance(message, Mapping):
            return {**message, "content": longer}
        changed = copy.copy(message)
        changed.content = longer
        return changed

    def inject(self, request: dict[str, Any], blocks: Mapping[int, str]) -> dict[str, Any]:
        """A request in which the user message at each index ends with its block of context.

        The end of the user's own message, and not the system prompt, because providers cache a request as a prefix:
        text that changes with every question must come after everything that stays the same."""
        messages = request.get("messages")
        if not blocks or not isinstance(messages, (list, tuple)):
            return request
        placed = [self._with_block(message, blocks[at]) if at in blocks else message for at, message in enumerate(messages)]
        return {**request, "messages": placed}

    def reply_text(self, response: Any) -> str:
        raise NotImplementedError

    def deltas(self) -> Callable[[Any], str]:
        """A reader for one pass over a stream: the text an event adds, or ""."""
        raise NotImplementedError


class OpenAIChat(Provider):
    def reply_text(self, response: Any) -> str:
        choices = sequence(get(response, "choices"))
        content = get(get(choices[0], "message"), "content") if choices else None
        return content if isinstance(content, str) else ""

    def deltas(self) -> Callable[[Any], str]:
        def read(chunk: Any) -> str:
            # The final chunk that carries usage has empty `choices`; with `n > 1` only the first choice is recorded.
            for choice in sequence(get(chunk, "choices")):
                if get(choice, "index") not in (None, 0):
                    continue
                content = get(get(choice, "delta"), "content")
                return content if isinstance(content, str) else ""
            return ""

        return read


class AnthropicMessages(Provider):
    # Callers turn a string into a block to put `cache_control` on it, and take it off again in the next request. With
    # the context always in a block of its own, both requests read as the same prefix.
    splits_strings = True

    def reply_text(self, response: Any) -> str:
        text = ""
        apart = False
        for block in sequence(get(response, "content")):
            kind = get(block, "type")
            piece = get(block, "text")
            if kind == "text" and isinstance(piece, str):
                # A reply with citations is split into adjacent blocks, joined directly; only texts separated by a tool
                # call get a newline.
                text += f"\n{piece}" if apart and text else piece
                apart = False
            elif kind not in ("thinking", "redacted_thinking"):
                apart = True
        return text

    def deltas(self) -> Callable[[Any], str]:
        last: list[Any] = []

        def read(event: Any) -> str:
            delta = get(event, "delta")
            if get(event, "type") != "content_block_delta" or get(delta, "type") != "text_delta":
                return ""
            piece = get(delta, "text")
            if not isinstance(piece, str):
                return ""
            index = get(event, "index")
            apart = bool(last) and isinstance(index, int) and isinstance(last[0], int) and index > last[0] + 1
            last[:] = [index]
            return f"\n{piece}" if apart else piece

        return read


# The spaces before a mark are removed with it ("Friday [c1]." becomes "Friday."); nothing else changes.
# The spaces are matched from the start of a whitespace run (``(?<![ \t])``): otherwise a long run with no mark after it
# is rescanned to its end from every position, which is quadratic.
_MARKS = re.compile(r"(?<![ \t])[ \t]*(?<![\w\]])((?:\[\s*c\d+(?:\s*[,;]\s*c\d+)*\s*\])+)")
_MARK_ID = re.compile(r"c\d+")


def without_citation_marks(text: str, citation_ids: Sequence[str]) -> str:
    """Remove the pack's citation marks (``[c1]``, ``[c1, c2]``) from text that is about to be stored.

    The first line of the context asks the model to cite with ``[c1]``, so replies carry these marks. A mark means
    something only within its pack: when the stored text is retrieved later, its ``[c1]`` would collide with the
    ``[c1]`` of the new pack. Only marks that exist in this pack are removed, and one that directly follows a letter or
    digit (``row[c1]``) is left alone."""
    if not citation_ids:
        return text
    known = set(citation_ids)
    return _MARKS.sub(lambda match: "" if all(mark in known for mark in _MARK_ID.findall(match.group(1))) else match.group(0), text)
