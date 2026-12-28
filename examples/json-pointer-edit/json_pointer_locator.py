"""Format-aware RFC 6901 JSON Pointer scalar locator.

Separates span location from any HTTP/storage write contract so edits
preserve UTF-8 BOM, line endings (CRLF/LF), whitespace, escapes, and
unrelated numbers byte-for-byte.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
from typing import Any

MAX_BASELINE_BYTES = 1024 * 1024  # 1 MiB
UTF8_BOM = b"\xef\xbb\xbf"


class LocatorError(ValueError):
    """Raised when input JSON, pointer, or replacement value is invalid."""


@dataclass(frozen=True)
class ScalarSpan:
    """Exact character span of a JSON scalar inside the decoded text."""

    start: int
    end: int
    raw: str
    value: Any
    has_bom: bool


@dataclass(frozen=True)
class TextEdit:
    """Minimal unique text replacement suitable for Mirabase files.edit()."""

    old_text: str
    new_text: str
    span_start: int
    span_end: int
    preview_before: str
    preview_after: str


def decode_strict_utf8(data: bytes) -> tuple[str, bool]:
    """Validate 1 MiB limit and strict UTF-8, keeping BOM state."""
    if len(data) > MAX_BASELINE_BYTES:
        raise LocatorError(
            f"Input exceeds 1 MiB baseline limit ({len(data)} > {MAX_BASELINE_BYTES} bytes)."
        )
    has_bom = data.startswith(UTF8_BOM)
    try:
        text = data.decode("utf-8", errors="strict")
    except UnicodeDecodeError as exc:
        raise LocatorError(f"Invalid UTF-8 byte sequence: {exc}") from exc
    return text, has_bom


def parse_json_pointer(pointer: str) -> list[str]:
    """Parse an RFC 6901 JSON Pointer into unescaped reference tokens."""
    if pointer == "":
        return []
    if not pointer.startswith("/"):
        raise LocatorError(f"JSON Pointer must be empty or start with '/': {pointer!r}")
    tokens: list[str] = []
    for raw_token in pointer[1:].split("/"):
        i = 0
        out: list[str] = []
        while i < len(raw_token):
            ch = raw_token[i]
            if ch == "~":
                if i + 1 >= len(raw_token) or raw_token[i + 1] not in ("0", "1"):
                    raise LocatorError(f"Invalid '~' escape in pointer segment: {raw_token!r}")
                out.append("~" if raw_token[i + 1] == "0" else "/")
                i += 2
            else:
                out.append(ch)
                i += 1
        tokens.append("".join(out))
    return tokens


def _parse_array_index(token: str) -> int:
    if token == "0":
        return 0
    if not token or token.startswith("0") or not token.isdigit():
        raise LocatorError(f"Invalid RFC 6901 array index: {token!r}")
    return int(token)


def _format_scalar(value: Any) -> str:
    """Validate that value is a JSON scalar and serialize it without touching other bytes."""
    if isinstance(value, (dict, list)):
        raise LocatorError("Replacement value must be a JSON scalar (string, number, boolean, or null).")
    try:
        return json.dumps(value, ensure_ascii=False, allow_nan=False)
    except (TypeError, ValueError) as exc:
        raise LocatorError(f"Invalid JSON scalar replacement value: {exc}") from exc


class _SpanScanner:
    """Strict single-pass JSON parser that records exact character spans."""

    def __init__(self, text: str, start_pos: int = 0) -> None:
        self.text = text
        self.n = len(text)
        self.pos = start_pos
        self._decoder = json.JSONDecoder()

    def _skip_ws(self) -> None:
        while self.pos < self.n and self.text[self.pos] in " \t\r\n":
            self.pos += 1

    def _expect(self, ch: str) -> None:
        if self.pos >= self.n or self.text[self.pos] != ch:
            raise LocatorError(f"Expected {ch!r} at offset {self.pos}.")
        self.pos += 1

    def _parse_string(self) -> tuple[int, int, str]:
        start = self.pos
        if start >= self.n or self.text[start] != '"':
            raise LocatorError(f"Expected string at offset {start}.")
        val, end = self._decoder.raw_decode(self.text, start)
        if not isinstance(val, str):
            raise LocatorError(f"Expected string at offset {start}.")
        self.pos = end
        return start, end, val

    def _parse_value(self, path: list[str], depth: int, target: list[str], result: list[ScalarSpan]) -> None:
        self._skip_ws()
        if self.pos >= self.n:
            raise LocatorError(f"Unexpected end of JSON at offset {self.pos}.")

        ch = self.text[self.pos]
        if ch == "{":
            self.pos += 1
            self._skip_ws()
            seen_keys: set[str] = set()
            if self.pos < self.n and self.text[self.pos] == "}":
                self.pos += 1
                return
            while True:
                self._skip_ws()
                _, _, key = self._parse_string()
                if key in seen_keys:
                    raise LocatorError(f"Ambiguous duplicate object key {key!r} at offset {self.pos}.")
                seen_keys.add(key)
                self._skip_ws()
                self._expect(":")
                self._skip_ws()
                self._parse_value(path + [key], depth + 1, target, result)
                self._skip_ws()
                if self.pos >= self.n:
                    raise LocatorError("Unterminated object.")
                if self.text[self.pos] == ",":
                    self.pos += 1
                    continue
                if self.text[self.pos] == "}":
                    self.pos += 1
                    return
                raise LocatorError(f"Expected ',' or '}}' at offset {self.pos}.")

        if ch == "[":
            self.pos += 1
            self._skip_ws()
            if self.pos < self.n and self.text[self.pos] == "]":
                self.pos += 1
                return
            index = 0
            while True:
                self._skip_ws()
                self._parse_value(path + [str(index)], depth + 1, target, result)
                index += 1
                self._skip_ws()
                if self.pos >= self.n:
                    raise LocatorError("Unterminated array.")
                if self.text[self.pos] == ",":
                    self.pos += 1
                    continue
                if self.text[self.pos] == "]":
                    self.pos += 1
                    return
                raise LocatorError(f"Expected ',' or ']' at offset {self.pos}.")

        # Scalar (string, number, true, false, null)
        start = self.pos
        try:
            val, end = self._decoder.raw_decode(self.text, start)
        except json.JSONDecodeError as exc:
            raise LocatorError(f"Invalid JSON value at offset {start}: {exc}") from exc
        if isinstance(val, float) and (val != val or val in (float("inf"), float("-inf"))):
            raise LocatorError(f"Non-standard JSON number at offset {start}.")
        self.pos = end
        if path == target:
            result.append(
                ScalarSpan(
                    start=start,
                    end=end,
                    raw=self.text[start:end],
                    value=val,
                    has_bom=self.text.startswith("\ufeff"),
                )
            )

    def scan_for_pointer(self, target: list[str]) -> ScalarSpan:
        result: list[ScalarSpan] = []
        self._parse_value([], 0, target, result)
        self._skip_ws()
        if self.pos != self.n:
            raise LocatorError(f"Unexpected trailing content at offset {self.pos}.")
        if not result:
            raise LocatorError(f"JSON Pointer target not found or is not a scalar: {'/' + '/'.join(target)}")
        return result[0]


def locate_scalar_span(data: bytes, pointer: str) -> tuple[str, ScalarSpan]:
    """Return decoded text and exact span for the scalar at RFC 6901 pointer."""
    tokens = parse_json_pointer(pointer)
    text, has_bom = decode_strict_utf8(data)
    start_pos = 1 if has_bom else 0
    scanner = _SpanScanner(text, start_pos=start_pos)
    span = scanner.scan_for_pointer(tokens)
    return text, span


def build_unique_text_edit(data: bytes, pointer: str, new_value: Any) -> TextEdit:
    """Build a minimal unique old_text/new_text edit for the scalar at pointer.

    Expands context around the target span until old_text appears exactly once
    in the document, avoiding replace_all completely.
    """
    new_raw = _format_scalar(new_value)
    text, span = locate_scalar_span(data, pointer)

    left = span.start
    right = span.end
    while True:
        old_text = text[left:right]
        if text.count(old_text) == 1:
            break
        expanded = False
        if left > 0:
            left -= 1
            expanded = True
        if text.count(text[left:right]) > 1 and right < len(text):
            right += 1
            expanded = True
        if not expanded:
            raise LocatorError("Could not build a unique matching text edit.")

    prefix = text[left : span.start]
    suffix = text[span.end : right]
    new_text = f"{prefix}{new_raw}{suffix}"

    p_start = max(0, left - 20)
    p_end = min(len(text), right + 20)
    return TextEdit(
        old_text=old_text,
        new_text=new_text,
        span_start=span.start,
        span_end=span.end,
        preview_before=text[p_start:p_end],
        preview_after=text[p_start:left] + new_text + text[right:p_end],
    )