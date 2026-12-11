from __future__ import annotations

import asyncio
import hashlib
import logging
import re
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Mapping, Sequence
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from google.adk.memory.base_memory_service import BaseMemoryService, SearchMemoryResponse
from google.adk.memory.memory_entry import MemoryEntry
from google.genai import types
from mirabase import Mirabase, MirabaseError, RequestOptions

from ._shared import SEARCH_QUERY_MAX_CHARS, fit

if TYPE_CHECKING:
    from google.adk.events.event import Event
    from google.adk.sessions.session import Session

_log = logging.getLogger("mirabase_google_adk")

# `<` and the two lookalikes a model reads as one: fullwidth `＜` and small `﹤`. ADK's ``PreloadMemoryTool`` puts the
# memories inside ``<PAST_CONVERSATIONS>``; written as ``&lt;``, stored text cannot close that block.
_ANGLE = re.compile("[<＜﹤]")
# What the service takes for a Space's ``external_id``.
_EXTERNAL_ID_MAX_CHARS = 256
# A name or id that goes into ``adk:<app_name>:<user_id>`` as it is: no ``:``, so the two parts cannot be told apart
# wrongly, and nothing the service refuses in an ``external_id`` (``/``, ``\``, ``%``, control characters).
_PLAIN_PART = re.compile(r"[A-Za-z0-9._@+\-]+")
_SEARCH_MAX_RESULTS = 50
# Three failed reads in a row pause reading for 30 seconds, as the other memory integrations do.
_PAUSE_AFTER_FAILURES = 3
_PAUSE_SECONDS = 30.0
# Sessions whose stored event ids a service object remembers; the oldest is dropped first. A dropped session is still
# not stored twice within 24 hours: the idempotency key of a turn depends only on the turn.
_TRACKED_SESSIONS = 1000

SpaceResolver = Callable[[str, str], Mirabase]
SpaceFinder = Callable[[str, str], Mirabase | None]


def default_external_id(app_name: str, user_id: str) -> str:
    """The ``external_id`` of the Space that keeps one user's memory of one ADK app. ADK scopes memory by app and user,
    and so does this.

    ``adk:<app_name>:<user_id>`` when both are made of letters, digits and ``. _ @ + -`` and the whole fits in 256
    characters; otherwise ``adk.sha256.<hex>``, the digest of both with their lengths, so two different pairs never
    share a Space."""
    external_id = f"adk:{app_name}:{user_id}"
    plain = _PLAIN_PART.fullmatch(app_name) is not None and _PLAIN_PART.fullmatch(user_id) is not None
    if plain and len(external_id) <= _EXTERNAL_ID_MAX_CHARS:
        return external_id
    framed = f"{len(app_name)}:{app_name}{len(user_id)}:{user_id}"
    return f"adk.sha256.{hashlib.sha256(framed.encode()).hexdigest()}"


def _text_of(content: types.Content | None) -> str:
    """The text a person or the model said: text parts, without thoughts. Function calls and their results are left
    out, so a stored conversation never holds a tool result without its call."""
    if content is None or not content.parts:
        return ""
    return "\n".join(part.text for part in content.parts if part.text and not part.thought).strip()


def _message(event: Event) -> dict[str, Any] | None:
    if getattr(event, "partial", None):
        return None
    text = _text_of(event.content)
    if not text:
        return None
    role = "user" if event.author == "user" else "assistant"
    message: dict[str, Any] = {"role": role, "content": text}
    if event.timestamp:
        message["timestamp"] = datetime.fromtimestamp(event.timestamp, UTC).isoformat().replace("+00:00", "Z")
    return message


def _entry(memory: Mapping[str, Any]) -> MemoryEntry:
    metadata = {
        key: memory[key]
        for key in ("kind", "entry_id", "path", "url", "valid_from", "valid_to")
        if memory.get(key) is not None
    }
    when = memory.get("occurred_at") or memory.get("modified_at")
    return MemoryEntry(
        id=memory.get("id"),
        content=types.Content(role="user", parts=[types.Part(text=_ANGLE.sub("&lt;", str(memory.get("text") or "")))]),
        custom_metadata={"source": "mirabase", **metadata},
        timestamp=when if isinstance(when, str) else None,
    )


class MirabaseMemoryService(BaseMemoryService):
    """Long-term memory for Google's Agent Development Kit on Mirabase: pass it as ``Runner(memory_service=...)``.

    - ``add_session_to_memory`` and ``add_events_to_memory`` store the text of the events, one Mirabase conversation
      batch per turn (ADK invocation), from which Mirabase distills memories on its side (no embedder or model call in
      your process). A turn's idempotency key depends only on the turn, so a session added again, by this process or
      by another within 24 hours, stores nothing twice; events this service object already stored are not sent at
      all. Tool calls, tool results and thoughts are not stored.
    - ``add_memory`` writes each ``MemoryEntry``'s text as a confirmed memory (``kind``, default ``preference``).
    - ``search_memory`` searches the user's memories by meaning and returns them as ``MemoryEntry`` items, current
      statements first; ``id`` is the Mirabase memory id and ``custom_metadata`` cites the source (``entry_id``,
      ``path``).
    - ``delete_memory`` forgets a memory of that user by that id (``mb.memories.restore`` brings it back); an id of
      another user's memory raises ``ValueError``.

    Each (app, user) pair has its own Space, ``external_id`` ``default_external_id(app_name, user_id)``. Writes find or
    create it (``mb.space_for``; creating needs ``knowledge:manage``); reads and deletes only look it up, so a
    read-only key works and a user with nothing stored gets no Space. Pass ``space_for`` to choose another mapping (it
    must return a client pinned to a Space) and ``find_space`` for its lookup; without ``find_space``, ``space_for`` is
    used for reads too. A client pinned to a Space is not used as it is: one service serves every user of the app.

    Memory never breaks the agent: a read that fails or takes longer than ``recall_timeout`` seconds returns no
    memories, three failed reads in a row pause reading for 30 seconds, and a failed write is logged.
    """

    def __init__(
        self,
        client: Mirabase,
        *,
        space_for: SpaceResolver | None = None,
        find_space: SpaceFinder | None = None,
        limit: int = 10,
        kind: str = "preference",
        redact_secrets: bool = True,
        memory_instructions: str | None = None,
        recall_timeout: float = 3.0,
    ) -> None:
        self._client = client
        self._recall_timeout = recall_timeout
        if space_for is None:
            self._space_for: SpaceResolver = lambda app, user: client.space_for(default_external_id(app, user))
            self._find_space: SpaceFinder = find_space or self._find_default
        else:
            self._space_for = space_for
            self._find_space = find_space or space_for
        self._limit = max(1, min(limit, _SEARCH_MAX_RESULTS))
        self._kind = kind
        self._redact_secrets = redact_secrets
        self._memory_instructions = memory_instructions
        self._spaces: dict[tuple[str, str], Mirabase] = {}
        self._stored: OrderedDict[tuple[str, str, str], set[str]] = OrderedDict()
        self._lock = threading.Lock()
        self._failures = 0
        self._paused_until = 0.0

    @property
    def client(self) -> Mirabase:
        """The client the service was given, not pinned to any user's Space."""
        return self._client

    def _read_options(self) -> RequestOptions:
        return RequestOptions(timeout=self._recall_timeout, max_retries=0)

    def _find_default(self, app_name: str, user_id: str) -> Mirabase | None:
        found = self._client.spaces.find_by_external_id(
            default_external_id(app_name, user_id), options=self._read_options()
        )
        return None if found is None else self._client.space(found["id"])

    def space_of(self, app_name: str, user_id: str, *, create: bool = False) -> Mirabase | None:
        """The client pinned to this user's Space of this app, or ``None`` when there is none yet and ``create`` is
        false. Blocking; ``mirabase_tools(service)`` calls it for every tool call."""
        key = (app_name, user_id)
        with self._lock:
            found = self._spaces.get(key)
        if found is not None:
            return found
        resolved = self._space_for(app_name, user_id) if create else self._find_space(app_name, user_id)
        if resolved is None:
            return None
        with self._lock:
            return self._spaces.setdefault(key, resolved)

    def _created(self, app_name: str, user_id: str) -> Mirabase:
        space = self.space_of(app_name, user_id, create=True)
        if space is None:
            raise RuntimeError(f"space_for returned no client for app {app_name!r}, user {user_id!r}")
        return space

    def _seen(self, key: tuple[str, str, str]) -> set[str]:
        with self._lock:
            seen = self._stored.get(key)
            if seen is None:
                return set()
            self._stored.move_to_end(key)
            return set(seen)

    def _mark(self, key: tuple[str, str, str], ids: Sequence[str]) -> None:
        with self._lock:
            self._stored.setdefault(key, set()).update(ids)
            self._stored.move_to_end(key)
            while len(self._stored) > _TRACKED_SESSIONS:
                self._stored.popitem(last=False)

    def _store(
        self,
        app_name: str,
        user_id: str,
        session_id: str,
        events: Sequence[Event],
        custom_metadata: Mapping[str, object] | None,
    ) -> None:
        key = (app_name, user_id, session_id)
        seen = self._seen(key)
        turns: dict[str, list[tuple[Event, dict[str, Any]]]] = {}
        for event in events:
            if event.id in seen:
                continue
            message = _message(event)
            if message is not None:
                turns.setdefault(event.invocation_id or event.id, []).append((event, message))
        if not turns:
            return
        # The caller's metadata first, so it cannot replace the keys that say where a batch came from.
        metadata: dict[str, str] = {
            str(name): value for name, value in (custom_metadata or {}).items() if isinstance(value, str)
        }
        metadata.update({"source": "google-adk", "adk_app": app_name[:200]})
        space = self._created(app_name, user_id)
        for turn, stored in turns.items():
            ids = [event.id for event, _ in stored]
            # Depends only on the turn and its events: a retry after a lost response, or the same session added again
            # by another process, is the same write and stores nothing twice.
            digest = hashlib.sha256("\n".join([app_name, user_id, session_id, turn, *ids]).encode()).hexdigest()
            space.conversations.add(
                [message for _, message in stored],
                session_id=session_id,
                metadata=metadata,
                redact_secrets=self._redact_secrets,
                memory_instructions=self._memory_instructions,
                idempotency_key=f"adk-{digest[:48]}",
            )
            self._mark(key, ids)

    async def _write(self, what: str, call: Callable[[], None]) -> None:
        try:
            await asyncio.to_thread(call)
        except Exception as error:  # noqa: BLE001 - a failed write is reported, never raised into the agent
            _log.warning("Mirabase could not store %s: %s", what, error)

    async def add_session_to_memory(self, session: Session) -> None:
        events = list(session.events)
        await self._write(
            f"session {session.id!r}",
            lambda: self._store(session.app_name, session.user_id, session.id, events, None),
        )

    async def add_events_to_memory(
        self,
        *,
        app_name: str,
        user_id: str,
        events: Sequence[Event],
        session_id: str | None = None,
        custom_metadata: Mapping[str, object] | None = None,
    ) -> None:
        batch = list(events)
        session = session_id or f"adk-{app_name}-{user_id}"
        await self._write(
            f"{len(batch)} events", lambda: self._store(app_name, user_id, session, batch, custom_metadata)
        )

    async def add_memory(
        self,
        *,
        app_name: str,
        user_id: str,
        memories: Sequence[MemoryEntry],
        custom_metadata: Mapping[str, object] | None = None,
    ) -> None:
        texts = [text for memory in memories if (text := _text_of(memory.content))]
        kind = custom_metadata.get("kind") if custom_metadata else None

        def write() -> None:
            space = self._created(app_name, user_id)
            space_id = space.pinned_space
            for text in texts:
                space.memories.create(
                    {
                        "scope": "project",
                        "space_id": space_id or "default",
                        "kind": kind if isinstance(kind, str) else self._kind,
                        "text": text,
                    }
                )

        if texts:
            await self._write(f"{len(texts)} memories", write)

    async def search_memory(self, *, app_name: str, user_id: str, query: str) -> SearchMemoryResponse:
        asked = fit(query, SEARCH_QUERY_MAX_CHARS)
        if not asked or time.monotonic() < self._paused_until:
            return SearchMemoryResponse()

        def search() -> list[Mapping[str, Any]]:
            space = self.space_of(app_name, user_id)
            if space is None:
                return []
            found = space.search(asked, output="memories", limit=self._limit, options=self._read_options())
            # SDK 0.5 returns the statements as the list; 0.4 put them on ``memories`` next to the passages.
            older = getattr(found, "memories", None)
            return list(older if older is not None else found)

        try:
            memories = await asyncio.to_thread(search)
        except Exception as error:  # noqa: BLE001 - a failed search means no memories, never a failed turn
            self._failures += 1
            if self._failures >= _PAUSE_AFTER_FAILURES:
                self._failures = 0
                self._paused_until = time.monotonic() + _PAUSE_SECONDS
            _log.warning("Mirabase memory search failed; recalling nothing: %s", error)
            return SearchMemoryResponse()
        self._failures = 0
        return SearchMemoryResponse(memories=[_entry(memory) for memory in memories if memory.get("text")])

    async def delete_memory(self, *, app_name: str, user_id: str, memory_id: str | None = None) -> None:
        if not memory_id:
            raise ValueError("delete_memory needs the memory id that search_memory returned")

        def delete() -> None:
            space = self.space_of(app_name, user_id)
            space_id = space.pinned_space if space is not None else None
            memory: Mapping[str, Any] | None = None
            if space is not None and space_id is not None:
                try:
                    memory = space.memories.get(memory_id)
                except MirabaseError as error:
                    if error.status != 404:
                        raise
            # ``memories.forget`` takes no Space: a key that reaches several users' Spaces could forget any of them,
            # so the memory must be this user's before it is forgotten.
            if space is None or memory is None or memory.get("space_id") != space_id:
                raise ValueError(f"{memory_id!r} is not a memory of user {user_id!r} in app {app_name!r}")
            space.memories.forget(memory_id)

        await asyncio.to_thread(delete)
