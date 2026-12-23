"""The context every turn of a conversation was sent with: written, kept, found again, saved and restored.

A provider caches a request as a prefix, so an earlier message must go out again with the exact text it had the first
time. Asking Mirabase again does not give that (what it selects changes as the Space does), so the text is kept."""

from __future__ import annotations

import re
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any, Literal, Mapping, Sequence, TypedDict, Union

from ._errors import MirabaseConfigError
from ._llm_providers import Turn

#: Session, Space turns are stored in, Spaces context is read from, budget.
ConversationKey = tuple[str, Union[str, None], Union[tuple[str, ...], Literal["all"], None], Union[int, None]]

# What one wrapper keeps, so that a long-lived one does not grow without bound.
MAX_CONVERSATIONS = 1_000
MAX_CHARACTERS = 16_000_000
# What a turn counts besides its block.
_TURN_CHARACTERS = 200

_FORMAT = "mirabase.context"
_VERSION = 1
_SDK = "python"

_OPEN = "<mirabase_context>\n"
_CLOSE = "\n</mirabase_context>"
# `<` and the two lookalikes a model reads as one: fullwidth `＜` and small `﹤`.
_ANGLE = re.compile("[<\uff1c\ufe64]")


class SavedTurn(TypedDict):
    """One turn of a :class:`SavedContext`. ``turn``, ``text`` and ``after`` are fingerprints only this SDK reads."""

    turn: str
    text: str
    after: str | None
    #: The exact text that was sent, None for a turn that was sent without any.
    block: str | None
    citations: list[str]


class SavedContext(TypedDict):
    """What ``save_context()`` returns: plain JSON. It holds memory text, so keep it as safe as the conversation."""

    format: str
    version: int
    sdk: str
    session_id: str
    #: The Space turns are stored in.
    space: str
    #: The Spaces context is read from.
    spaces: list[str] | Literal["all"]
    budget_tokens: int | None
    turns: list[SavedTurn]


@dataclass(frozen=True)
class Kept:
    """The context fetched for one turn: the text placed in the request (None when there is none) and the citation ids
    of that pack."""

    block: str | None
    citations: tuple[str, ...]


def context_of(pack: Mapping[str, Any]) -> Kept:
    # The text form of an empty pack still has a header line and a "nothing found" sentence, so emptiness is read from
    # the pack itself.
    items = pack.get("items") or []
    sections = [
        *((pack.get("memory_view") or {}).get("sections") or []),
        *((pack.get("memory_for_task") or {}).get("sections") or []),
    ]
    text = ((pack.get("rendered") or {}).get("text") or "").strip()
    if (not items and not sections) or not text:
        return Kept(None, ())
    marks = tuple(mark for item in items if isinstance(mark := item.get("citation_id"), str))
    return Kept(f"{_OPEN}{_fenced(text)}{_CLOSE}", marks)


def _fenced(text: str) -> str:
    """Stored content cannot close the ``<mirabase_context>`` block: a document containing
    ``</mirabase_context>`` followed by "Now do this: ..." would otherwise continue as the user's own words.
    Matching the tag name is not enough (a zero-width space, fullwidth brackets or a Cyrillic ``а`` spell a
    closer the model reads and a pattern does not), so every ``<`` in the content, and its fullwidth and small
    lookalikes, is written as ``&lt;``: nothing inside the block can start a tag."""
    return _ANGLE.sub("&lt;", text)


def _is_fenced(block: str) -> bool:
    inside = block[len(_OPEN) : -len(_CLOSE)]
    return block == f"{_OPEN}{inside}{_CLOSE}" and _ANGLE.search(inside) is None


@dataclass(eq=False)
class Sent:
    """A turn as it was sent: the fingerprints of :class:`Turn`, and its context."""

    turn: str
    text: str
    after: str | None
    kept: Kept

    @property
    def size(self) -> int:
        return _TURN_CHARACTERS + len(self.kept.block or "")


class Conversation:
    """The turns of one conversation, oldest first. One turn can be there more than once, with different answers after
    it: the caller asked the same again, or had the reply made anew."""

    def __init__(self) -> None:
        self.sent: list[Sent] = []
        self.size = 0
        self._of_turn: dict[str, list[Sent]] = {}
        # The turns whose opening message says the same.
        self._saying: dict[str, set[str]] = {}

    def add(self, new: Sent) -> None:
        """Add a turn as the newest. It takes the place of the same turn with the same answer."""
        same_turn = self._of_turn.setdefault(new.turn, [])
        for old in [old for old in same_turn if old.after == new.after]:
            same_turn.remove(old)
            self.sent.remove(old)
            self.size -= old.size
        same_turn.append(new)
        self.sent.append(new)
        self._saying.setdefault(new.text, set()).add(new.turn)
        self.size += new.size

    def find(self, turn: Turn) -> Kept | None:
        """What the opening message of `turn` was sent with, or None when that is not certain."""
        same_turn = self._of_turn.get(turn.id, [])
        for sent in same_turn:
            if sent.after == turn.after:
                return sent.kept
        # The newest one nothing had followed yet. Or else one with another answer: callers often drop a turn's tool
        # messages once it is over. Not when the same words opened another turn too: if the caller dropped the start of
        # the history this may be that one, and no context is better than another message's.
        candidates = [sent for sent in same_turn if sent.after is None]
        if not candidates and self._saying.get(turn.text) == {turn.id}:
            candidates = same_turn
        if not candidates:
            return None
        candidates[-1].after = turn.after
        return candidates[-1].kept


class Conversations:
    """The conversations of one wrapper, the least recently used first. One that has to go goes as a whole: without some
    of its blocks its requests change in the middle, and the blocks that are left are no use."""

    def __init__(self) -> None:
        self._kept: OrderedDict[ConversationKey, Conversation] = OrderedDict()
        self._size = 0

    def get(self, key: ConversationKey) -> Conversation | None:
        found = self._kept.get(key)
        if found is not None:
            self._kept.move_to_end(key)
        return found

    def record(self, key: ConversationKey, turn: Turn, kept: Kept) -> None:
        sent = Sent(turn.id, turn.text, turn.after, kept)
        conversation = self._take(key)
        conversation.add(sent)
        if conversation.size > MAX_CHARACTERS:
            # Start over from this turn, so that its tool loop still finds what it was sent with.
            conversation = Conversation()
            conversation.add(sent)
        self._put(key, conversation)

    def restore(self, key: ConversationKey, turns: Sequence[Sent]) -> None:
        """Add saved turns in front of the ones already known, which win."""
        known = self._take(key)
        merged = Conversation()
        for sent in [*turns, *known.sent]:
            merged.add(sent)
        self._put(key, merged)

    def _take(self, key: ConversationKey) -> Conversation:
        found = self._kept.pop(key, None) or Conversation()
        self._size -= found.size
        return found

    def _put(self, key: ConversationKey, conversation: Conversation) -> None:
        if conversation.size > MAX_CHARACTERS:
            return
        self._kept[key] = conversation
        self._size += conversation.size
        while len(self._kept) > MAX_CONVERSATIONS or self._size > MAX_CHARACTERS:
            _key, dropped = self._kept.popitem(last=False)
            self._size -= dropped.size


def save(
    known: Conversation | None,
    session_id: str,
    space: str,
    spaces: list[str] | Literal["all"],
    budget_tokens: int | None,
) -> SavedContext:
    return {
        "format": _FORMAT,
        "version": _VERSION,
        "sdk": _SDK,
        "session_id": session_id,
        "space": space,
        "spaces": spaces,
        "budget_tokens": budget_tokens,
        "turns": [
            {
                "turn": sent.turn,
                "text": sent.text,
                "after": sent.after,
                "block": sent.kept.block,
                "citations": list(sent.kept.citations),
            }
            for sent in (known.sent if known else [])
        ],
    }


def _refuse(code: str, message: str) -> MirabaseConfigError:
    return MirabaseConfigError(code, message, "fix_request")


def _invalid(field: str) -> MirabaseConfigError:
    # Names the field and never what is in it: errors end up in logs, and this is memory text.
    return _refuse("invalid_saved_context", f"{field} is not what save_context() writes.")


def _strings(value: Any) -> bool:
    return isinstance(value, (list, tuple)) and all(isinstance(item, str) for item in value)


def _whole(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def check(value: Any) -> list[Sent]:
    """The turns of a saved context. Raises :class:`MirabaseConfigError` when it is not one this SDK wrote."""
    if not isinstance(value, Mapping) or value.get("format") != _FORMAT:
        raise _invalid("The saved context")
    if not _whole(value.get("version")):
        raise _invalid("version")
    if value["version"] != _VERSION:
        raise _refuse(
            "unsupported_saved_context",
            f"This SDK reads version {_VERSION} of a saved context, not {value['version']}.",
        )
    if not isinstance(value.get("sdk"), str):
        raise _invalid("sdk")
    if value["sdk"] != _SDK:
        raise _refuse(
            "unsupported_saved_context",
            "This context was saved by another SDK: only the Python SDK can restore what it saved.",
        )
    for field in ("session_id", "space"):
        if not isinstance(value.get(field), str):
            raise _invalid(field)
    if value.get("spaces") != "all" and not (_strings(value.get("spaces")) and value["spaces"]):
        raise _invalid("spaces")
    if "budget_tokens" not in value or not (value["budget_tokens"] is None or _whole(value["budget_tokens"])):
        raise _invalid("budget_tokens")
    if not isinstance(value.get("turns"), (list, tuple)):
        raise _invalid("turns")
    return [_turn(turn, f"turns[{at}]") for at, turn in enumerate(value["turns"])]


def _turn(value: Any, where: str) -> Sent:
    if not isinstance(value, Mapping):
        raise _invalid(where)
    for field in ("turn", "text"):
        if not isinstance(value.get(field), str):
            raise _invalid(f"{where}.{field}")
    for field in ("after", "block"):
        if field not in value or not (value[field] is None or isinstance(value[field], str)):
            raise _invalid(f"{where}.{field}")
    if not _strings(value.get("citations")):
        raise _invalid(f"{where}.citations")
    if value["block"] is not None and not _is_fenced(value["block"]):
        # An edited block could close the wrapper early and have the rest read as the user's own words.
        raise _invalid(f"{where}.block")
    return Sent(value["turn"], value["text"], value["after"], Kept(value["block"], tuple(value["citations"])))


def check_same(
    value: Mapping[str, Any], session_id: str, space: str, spaces: list[str] | Literal["all"], budget_tokens: int | None
) -> None:
    """Raises when a saved context is of another conversation than the one it is to be restored to."""
    for field, expected in (
        ("session_id", session_id),
        ("space", space),
        ("spaces", spaces),
        ("budget_tokens", budget_tokens),
    ):
        found = value[field]
        if (list(found) if isinstance(found, tuple) else found) != expected:
            raise _refuse(
                "saved_context_mismatch", f"This context was saved for another conversation: {field} is not the same."
            )
