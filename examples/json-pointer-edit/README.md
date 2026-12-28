# JSON Pointer Conditional Edit Example

Client-side example for replacing an existing JSON scalar at an RFC 6901 JSON Pointer using Mirabase's existing text edit contract (`mb.files.edit` with `If-Match`).

## Files

- `json_pointer_locator.py` — Format-aware RFC 6901 scalar locator (no HTTP dependency). Validates strict UTF-8 and the 1 MiB baseline limit, rejects duplicate object keys/missing paths/non-scalar replacements, preserves BOM, CRLF/LF, whitespace, escapes, and unrelated numbers, and builds a minimal unique `old_text`/`new_text` edit without `replace_all`.
- `json_pointer_edit.py` — Conditional write flow with `If-Match` and HTTP 412 retry, plus a two-agent demo (`/review` and `/release` on `{"review":"Friday", "release":"Friday"}\r\n`).
- `test_json_pointer_edit.py` — Offline `unittest` suite covering BOM, CRLF, escapes, array indices, duplicate keys, missing paths, invalid UTF-8/oversized input, and 412 retry.

## Run

Offline tests and demo:

```bash
python3 test_json_pointer_edit.py -v
python3 json_pointer_edit.py
```
