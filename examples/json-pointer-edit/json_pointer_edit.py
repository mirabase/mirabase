"""Conditional JSON Pointer edit example using Mirabase's existing text edit contract.

Offline demo:
    python3 examples/json-pointer-edit/json_pointer_edit.py

Live engine check (when MIRABASE_API_URL is set):
    MIRABASE_API_URL=http://localhost:8080 python3 examples/json-pointer-edit/json_pointer_edit.py
"""

from __future__ import annotations

import os
from typing import Any, Protocol

from json_pointer_locator import TextEdit, build_unique_text_edit


class PreconditionFailed(RuntimeError):
    """Raised on HTTP 412 when If-Match does not match the current version."""


class FileStore(Protocol):
    def read(self, path: str) -> tuple[bytes, str]: ...
    def edit(self, path: str, old_text: str, new_text: str, if_match: str) -> str: ...


class InMemoryFileStore:
    """Offline store mimicking Mirabase read/edit with strict ETag If-Match."""

    def __init__(self, initial: dict[str, bytes]) -> None:
        self._files = dict(initial)
        self._versions: dict[str, int] = {p: 1 for p in initial}

    def _etag(self, path: str) -> str:
        return f'"v{self._versions[path]}"'

    def read(self, path: str) -> tuple[bytes, str]:
        return self._files[path], self._etag(path)

    def edit(self, path: str, old_text: str, new_text: str, if_match: str) -> str:
        current_etag = self._etag(path)
        if if_match != current_etag:
            raise PreconditionFailed(f"412 stale ETag: sent {if_match}, current is {current_etag}")
        text = self._files[path].decode("utf-8", errors="strict")
        count = text.count(old_text)
        if count == 0:
            raise ValueError(f"422 old_text not found: {old_text!r}")
        if count > 1:
            raise ValueError(f"422 ambiguous old_text ({count} matches): {old_text!r}")
        updated = text.replace(old_text, new_text, 1)
        self._files[path] = updated.encode("utf-8")
        self._versions[path] += 1
        return self._etag(path)


class MirabaseFileStore:
    """Adapter over the official Mirabase Python SDK."""

    def __init__(self, base_url: str) -> None:
        from mirabase import Mirabase

        self._mb = Mirabase(base_url=base_url)

    def read(self, path: str) -> tuple[bytes, str]:
        f = self._mb.files.read(path)
        content = f.content if isinstance(f.content, bytes) else f.content.encode("utf-8")
        return content, f.etag

    def edit(self, path: str, old_text: str, new_text: str, if_match: str) -> str:
        res = self._mb.files.edit(
            path,
            {"old_text": old_text, "new_text": new_text},
            if_match=if_match,
        )
        return res.get("etag") or res.get("version_id", "")


def edit_json_pointer(
    store: FileStore,
    path: str,
    pointer: str,
    new_value: Any,
    *,
    max_retries: int = 3,
) -> tuple[str, TextEdit]:
    """Read, plan a unique edit, and submit with If-Match. Retry on 412."""
    for attempt in range(1, max_retries + 1):
        data, etag = store.read(path)
        edit = build_unique_text_edit(data, pointer, new_value)
        try:
            new_etag = store.edit(path, edit.old_text, edit.new_text, if_match=etag)
            return new_etag, edit
        except Exception as exc:
            is_412 = isinstance(exc, PreconditionFailed) or getattr(exc, "status_code", None) == 412
            if not is_412 or attempt == max_retries:
                raise
    raise RuntimeError("Unreachable")


def run_two_agent_demo(store: FileStore, path: str) -> None:
    # Both agents read the same initial version.
    initial_data, initial_etag = store.read(path)
    print(f"Initial ({initial_etag}): {initial_data!r}")

    # Agent A updates /review first -> succeeds.
    edit_a = build_unique_text_edit(initial_data, "/review", "Monday")
    print(f"Agent A edit: {edit_a.old_text!r} -> {edit_a.new_text!r}")
    etag_after_a = store.edit(path, edit_a.old_text, edit_a.new_text, if_match=initial_etag)
    print(f"Agent A committed -> {etag_after_a}")

    # Agent B attempts stale write for /release -> gets 412.
    edit_b_stale = build_unique_text_edit(initial_data, "/release", "Tuesday")
    try:
        store.edit(path, edit_b_stale.old_text, edit_b_stale.new_text, if_match=initial_etag)
    except Exception as exc:
        print(f"Agent B stale write rejected as expected: {exc}")

    # Agent B re-reads, re-plans, and commits cleanly without losing Agent A's edit.
    etag_after_b, edit_b = edit_json_pointer(store, path, "/release", "Tuesday")
    print(f"Agent B re-planned edit: {edit_b.old_text!r} -> {edit_b.new_text!r}")
    print(f"Agent B committed -> {etag_after_b}")

    final_data, _ = store.read(path)
    print(f"Final bytes: {final_data!r}")


if __name__ == "__main__":
    target_path = "/decisions/release.json"
    base_url = os.environ.get("MIRABASE_API_URL")
    if base_url:
        live_store = MirabaseFileStore(base_url)
        run_two_agent_demo(live_store, target_path)
    else:
        offline_store = InMemoryFileStore(
            {target_path: b'{"review":"Friday", "release":"Friday"}\r\n'}
        )
        run_two_agent_demo(offline_store, target_path)