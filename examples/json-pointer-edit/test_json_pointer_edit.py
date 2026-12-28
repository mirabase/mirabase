import unittest

from json_pointer_edit import InMemoryFileStore, PreconditionFailed, edit_json_pointer
from json_pointer_locator import (
    MAX_BASELINE_BYTES,
    LocatorError,
    build_unique_text_edit,
    decode_strict_utf8,
    parse_json_pointer,
)


class JsonPointerLocatorTests(unittest.TestCase):
    def test_preserves_bom_crlf_whitespace_and_escapes(self) -> None:
        raw = b'\xef\xbb\xbf{\r\n  "a/b": "old\\nval",\r\n  "m~n": 1.00,\r\n  "dup": "same",\r\n  "other": "same"\r\n}\r\n'
        edit = build_unique_text_edit(raw, "/dup", "changed")
        text = raw.decode("utf-8")
        self.assertEqual(text.count(edit.old_text), 1)
        updated = text.replace(edit.old_text, edit.new_text, 1).encode("utf-8")
        self.assertTrue(updated.startswith(b"\xef\xbb\xbf"))
        self.assertIn(b'"a/b": "old\\nval"', updated)
        self.assertIn(b'"m~n": 1.00', updated)
        self.assertIn(b'"dup": "changed"', updated)
        self.assertIn(b'"other": "same"', updated)
        self.assertTrue(updated.endswith(b"}\r\n"))

    def test_rfc6901_escaped_segments(self) -> None:
        self.assertEqual(parse_json_pointer("/a~1b/m~0n"), ["a/b", "m~n"])
        raw = b'{"a/b": {"m~n": "Friday"}}\r\n'
        edit = build_unique_text_edit(raw, "/a~1b/m~0n", "Monday")
        updated = raw.decode("utf-8").replace(edit.old_text, edit.new_text, 1)
        self.assertEqual(updated, '{"a/b": {"m~n": "Monday"}}\r\n')

    def test_array_index(self) -> None:
        raw = b'{"dates": ["Friday", "Friday"]}\n'
        edit = build_unique_text_edit(raw, "/dates/1", "Monday")
        updated = raw.decode("utf-8").replace(edit.old_text, edit.new_text, 1)
        self.assertEqual(updated, '{"dates": ["Friday", "Monday"]}\n')

    def test_rejects_duplicate_keys(self) -> None:
        raw = b'{"review": "Friday", "review": "Monday"}'
        with self.assertRaises(LocatorError):
            build_unique_text_edit(raw, "/review", "Tuesday")

    def test_rejects_missing_path(self) -> None:
        raw = b'{"review": "Friday"}'
        with self.assertRaises(LocatorError):
            build_unique_text_edit(raw, "/missing", "Tuesday")

    def test_rejects_non_scalar_replacement(self) -> None:
        raw = b'{"review": "Friday"}'
        with self.assertRaises(LocatorError):
            build_unique_text_edit(raw, "/review", {"nested": True})

    def test_rejects_invalid_utf8_and_oversized_input(self) -> None:
        with self.assertRaises(LocatorError):
            decode_strict_utf8(b"\xff\xfe")
        with self.assertRaises(LocatorError):
            decode_strict_utf8(b"a" * (MAX_BASELINE_BYTES + 1))

    def test_two_agent_412_retry_preserves_both_changes(self) -> None:
        path = "/decisions/release.json"
        store = InMemoryFileStore({path: b'{"review":"Friday", "release":"Friday"}\r\n'})
        data, etag = store.read(path)

        # Agent A edits /review
        edit_a = build_unique_text_edit(data, "/review", "Monday")
        store.edit(path, edit_a.old_text, edit_a.new_text, if_match=etag)

        # Agent B stale edit fails with 412
        edit_b_stale = build_unique_text_edit(data, "/release", "Tuesday")
        with self.assertRaises(PreconditionFailed):
            store.edit(path, edit_b_stale.old_text, edit_b_stale.new_text, if_match=etag)

        # Agent B re-reads, re-plans, and succeeds
        edit_json_pointer(store, path, "/release", "Tuesday")
        final_data, _ = store.read(path)
        self.assertEqual(final_data, b'{"review":"Monday", "release":"Tuesday"}\r\n')


if __name__ == "__main__":
    unittest.main()