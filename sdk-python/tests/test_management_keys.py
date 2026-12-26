"""Management keys, and the calls they are made for."""

from __future__ import annotations

import json
import unittest

from fake_server import FakeServer
from mirabase import Mirabase


class ManagementKeysTest(unittest.TestCase):
    def setUp(self) -> None:
        self.server = FakeServer()
        self.addCleanup(self.server.stop)
        self.mb = Mirabase(api_key="mb_manage_test", base_url=self.server.url, sleep=lambda _: None)

    def test_create_list_and_revoke(self) -> None:
        self.server.route("POST", "/v2/management-keys", {"status": 201, "json": {"id": "key_m", "token": "mb_manage_x"}})
        self.server.route("GET", "/v2/management-keys", {"json": {"data": [{"id": "key_m"}]}})
        self.server.route("DELETE", "/v2/management-keys/key_m", {"json": {"id": "key_m", "revoked_issued_keys": 0}})
        self.assertEqual(self.mb.management_keys.create({"name": "team setup"}).get("token"), "mb_manage_x")
        self.assertEqual(len(self.mb.management_keys.list()["data"]), 1)
        self.mb.management_keys.revoke("key_m")
        self.mb.management_keys.revoke("key_m", revoke_issued_keys=True)
        first, second = self.server.to("DELETE", "/v2/management-keys/key_m")
        self.assertNotIn("revoke_issued_keys", str(first.query))
        self.assertIn("true", str(second.query))

    def test_narrow_transfer_delete_and_remove(self) -> None:
        self.server.route("PATCH", "/v2/api-keys/key_1", {"json": {"id": "key_1"}})
        self.server.route("POST", "/v2/spaces/spc_1/transfer", {"json": {"space_id": "spc_1", "owner_id": "prn_2"}})
        self.server.route("DELETE", "/v2/spaces/spc_1", {"json": {"space_id": "spc_1", "deleted": True, "entries": 0}})
        self.server.route("DELETE", "/v2/principals/prn_1", {"json": {"id": "prn_1", "removed": True}})
        self.mb.keys.narrow("key_1", {"grant_capabilities": ["knowledge:read"]})
        self.assertEqual(json.loads(self.server.to("PATCH", "/v2/api-keys/key_1")[0].body), {"grant_capabilities": ["knowledge:read"]})
        self.mb.spaces.transfer("spc_1", "prn_2")
        self.assertEqual(json.loads(self.server.to("POST", "/v2/spaces/spc_1/transfer")[0].body), {"actor_id": "prn_2"})
        self.mb.spaces.delete("spc_1", confirm_name="Old plans")
        self.assertIn("Old plans", str(self.server.to("DELETE", "/v2/spaces/spc_1")[0].query))
        self.assertTrue(self.mb.principals.remove("prn_1")["removed"])


if __name__ == "__main__":
    unittest.main()
