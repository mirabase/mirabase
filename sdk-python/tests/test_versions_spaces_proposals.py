"""HTTP contracts for Version, Space and file Proposal resources."""

from __future__ import annotations

import json
import unittest
from typing import Any

from fake_server import FakeServer
from mirabase import Mirabase

ENTRY = "/v2/entries/ent_1"
SPACES = "/v2/spaces"
PROPOSAL = "/v2/proposals/prp_1"
DATE = "2026-01-01T00:00:00Z"
VERSION = {
    "id": "ver_1", "entry_id": "ent_1", "status": "published", "created_at": DATE, "written_by": None,
}
DIFF = {
    "entry_id": "ent_1", "from_version_id": "ver_1", "to_version_id": "ver_2", "identical": True,
    "basis": "original", "unified_diff": "",
}
SPACE = {
    "id": "spc_1", "name": "Project", "external_id": "external-1", "is_default": False,
    "access_role": "owner", "require_if_match_for_agents": False, "created_at": DATE, "updated_at": DATE,
}
FILE_PROPOSAL = {
    "id": "prp_1", "space_id": "spc_1", "entry_id": "ent_1", "path": "/a.md", "status": "open",
    "base_version_id": "ver_1", "proposed_version_id": "ver_2", "size_bytes": 42,
    "media_type": "text/markdown", "created_at": DATE,
}


class VersionsSpacesProposalsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.server = FakeServer()
        self.addCleanup(self.server.stop)
        self.mb = Mirabase(api_key="mb_test", base_url=self.server.url, sleep=lambda _: None)
        self.addCleanup(self.mb.close)

    def assert_requests(self, *expected: tuple[str, str, dict[str, str], Any]) -> None:
        self.assertEqual(
            [(r.method, r.path, r.query, json.loads(r.body) if r.body else None) for r in self.server.requests],
            list(expected),
        )

    def test_versions_get(self) -> None:
        path = f"{ENTRY}/versions/ver_1"
        self.server.route("GET", path, {"json": VERSION})
        self.assertEqual(self.mb.versions.get("ent_1", "ver_1"), VERSION)
        self.assert_requests(("GET", path, {}, None))

    def test_versions_diff_optional_to(self) -> None:
        path = f"{ENTRY}/diff"
        self.server.route("GET", path, {"json": DIFF})
        self.assertEqual(self.mb.versions.diff("ent_1", "ver_1"), DIFF)
        self.assertEqual(self.mb.versions.diff("ent_1", "ver_1", to="ver_2"), DIFF)
        self.assert_requests(
            ("GET", path, {"from": "ver_1"}, None),
            ("GET", path, {"from": "ver_1", "to": "ver_2"}, None),
        )

    def test_versions_diff_by_file_path(self) -> None:
        self.server.with_default_space()
        files = "/v2/spaces/spc_default/files"
        self.server.route("HEAD", files, {"headers": {"Mirabase-Entry-Id": "ent_1"}})
        self.server.route("GET", f"{ENTRY}/diff", {"json": DIFF})
        self.assertEqual(self.mb.versions.diff({"path": "/a.md"}, "ver_1", to="ver_2"), DIFF)
        self.assert_requests(
            ("GET", f"{SPACES}/default", {}, None),
            ("HEAD", files, {"path": "/a.md"}, None),
            ("GET", f"{ENTRY}/diff", {"from": "ver_1", "to": "ver_2"}, None),
        )

    def test_versions_lineage(self) -> None:
        path = f"{ENTRY}/lineage"
        lineage = {"entry_id": "ent_1", "origin": {"kind": "created"}, "data": [], "next_cursor": "next"}
        self.server.route("GET", path, {"json": lineage})
        self.assertEqual(self.mb.versions.lineage("ent_1", cursor="cursor-1", limit=5), lineage)
        self.assert_requests(("GET", path, {"cursor": "cursor-1", "limit": "5"}, None))

    def test_versions_set_message(self) -> None:
        path = f"{ENTRY}/versions/ver_1/message"
        updated = {**VERSION, "message": "Update design"}
        self.server.route("PATCH", path, {"json": updated})
        self.assertEqual(self.mb.versions.set_message("ent_1", "ver_1", "Update design"), updated)
        self.assert_requests(("PATCH", path, {}, {"message": "Update design"}))

    def test_spaces_list_two_pages(self) -> None:
        other = {**SPACE, "id": "spc_2", "name": "Second", "external_id": "external-2"}
        self.server.queue("GET", SPACES, {"json": {"data": [SPACE], "next_cursor": "cursor-2"}})
        self.server.queue("GET", SPACES, {"json": {"data": [other]}})
        self.assertEqual(list(self.mb.spaces.list(limit=1)), [SPACE, other])
        self.assert_requests(
            ("GET", SPACES, {"limit": "1"}, None),
            ("GET", SPACES, {"limit": "1", "cursor": "cursor-2"}, None),
        )

    def test_spaces_default(self) -> None:
        space = {**SPACE, "is_default": True}
        self.server.route("GET", f"{SPACES}/default", {"json": space})
        self.server.route("GET", f"{SPACES}/spc_1", {"json": space})
        self.assertEqual(self.mb.spaces.default(), space)
        self.assert_requests(
            ("GET", f"{SPACES}/default", {}, None),
            ("GET", f"{SPACES}/spc_1", {}, None),
        )

    def test_spaces_create(self) -> None:
        self.server.route("POST", SPACES, {"status": 201, "json": SPACE})
        body = {"name": "Project", "external_id": "external-1"}
        self.assertEqual(self.mb.spaces.create({"name": "Project", "external_id": "external-1"}), SPACE)
        self.assert_requests(("POST", SPACES, {}, body))

    def test_spaces_find_by_external_id_match_and_missing(self) -> None:
        self.server.queue("GET", SPACES, {"json": {"data": [SPACE]}})
        self.server.queue("GET", SPACES, {"json": {"data": []}})
        self.assertEqual(self.mb.spaces.find_by_external_id("external-1"), SPACE)
        self.assertIsNone(self.mb.spaces.find_by_external_id("missing"))
        self.assert_requests(
            ("GET", SPACES, {"external_id": "external-1"}, None),
            ("GET", SPACES, {"external_id": "missing"}, None),
        )

    def test_proposals_get(self) -> None:
        self.server.route("GET", PROPOSAL, {"json": FILE_PROPOSAL})
        self.assertEqual(self.mb.proposals.get("prp_1"), FILE_PROPOSAL)
        self.assert_requests(("GET", PROPOSAL, {}, None))

    def test_proposals_diff_optional_against(self) -> None:
        path = f"{PROPOSAL}/diff"
        self.server.route("GET", path, {"json": DIFF})
        self.assertEqual(self.mb.proposals.diff("prp_1"), DIFF)
        self.assertEqual(self.mb.proposals.diff("prp_1", against="latest"), DIFF)
        self.assert_requests(
            ("GET", path, {}, None),
            ("GET", path, {"against": "latest"}, None),
        )

    def test_proposals_reject(self) -> None:
        path = f"{PROPOSAL}/reject"
        rejected = {**FILE_PROPOSAL, "status": "rejected"}
        self.server.route("POST", path, {"json": rejected})
        self.assertEqual(self.mb.proposals.reject("prp_1"), rejected)
        self.assert_requests(("POST", path, {}, {}))


if __name__ == "__main__":
    unittest.main()
