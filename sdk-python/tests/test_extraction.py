"""A Space's extraction settings (``spaces.update`` with ``extraction``) and the custom type a memory carries."""

from __future__ import annotations

import json
import unittest
from urllib.parse import quote

from fake_server import FakeServer
from mirabase import Mirabase, types

MEDICATION: types.ExtractionType = {
    "name": "medication",
    "description": "A medicine the user takes.",
    "attributes": [
        {"name": "dose_mg", "type": "number"},
        {"name": "frequency", "type": "string", "enum": ["daily", "weekly"], "required": True},
    ],
}
EXTRACTION: types.ExtractionSettings = {"instructions": "Remember medicines and doses.", "types": [MEDICATION]}
SPACE = {
    "id": "spc_1",
    "name": "Health",
    "is_default": False,
    "access_role": "owner",
    "extraction": EXTRACTION,
    "created_at": "2026-12-10T08:00:00.000Z",
    "updated_at": "2026-12-10T08:00:00.000Z",
}
MEMORY = {
    "id": "fact:ent_1:f1",
    "entry_id": "ent_1",
    "space_id": "spc_1",
    "scope": "project",
    "kind": "fact",
    "status": "confirmed",
    "text": "Takes 20 mg of atorvastatin daily.",
    "pinned": False,
    "custom_type": "medication",
    "attributes": {"dose_mg": 20, "frequency": "daily"},
    "created_at": "2026-12-10T08:00:00.000Z",
    "updated_at": "2026-12-10T08:00:00.000Z",
}


class Extraction(unittest.TestCase):
    def setUp(self) -> None:
        self.server = FakeServer()
        self.addCleanup(self.server.stop)
        self.client = Mirabase(api_key="mb_live_test", base_url=self.server.url, sleep=lambda _: None)

    def test_update_sends_the_settings_and_the_space_carries_them(self) -> None:
        self.server.route("PATCH", "/v2/spaces/spc_1", {"json": SPACE})
        space = self.client.spaces.update("spc_1", {"extraction": EXTRACTION})
        self.assertEqual(space["extraction"]["types"][0]["attributes"][1]["enum"], ["daily", "weekly"])
        self.assertEqual(json.loads(self.server.to("PATCH", "/v2/spaces/spc_1")[0].body), {"extraction": EXTRACTION})

    def test_null_clears_one_part_or_everything(self) -> None:
        self.server.route("PATCH", "/v2/spaces/spc_1", {"json": {key: value for key, value in SPACE.items() if key != "extraction"}})
        self.client.spaces.update("spc_1", {"extraction": {"types": None}})
        self.client.spaces.update("spc_1", {"extraction": None})
        sent = [json.loads(request.body) for request in self.server.to("PATCH", "/v2/spaces/spc_1")]
        self.assertEqual(sent, [{"extraction": {"types": None}}, {"extraction": None}])

    def test_a_memory_carries_its_custom_type(self) -> None:
        self.server.route("GET", "/v2/memories/" + quote(MEMORY["id"], safe=""), {"json": MEMORY})
        memory = self.client.memories.get(MEMORY["id"])
        self.assertEqual(memory["custom_type"], "medication")
        self.assertEqual(memory["attributes"], {"dose_mg": 20, "frequency": "daily"})


if __name__ == "__main__":
    unittest.main()
