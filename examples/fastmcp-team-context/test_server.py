"""Runs server.py as its own process, without a key, and calls it as two clients: one can write, one can only read."""

import asyncio
import json
import os
import socket
import subprocess
import sys
import time
import unittest
from pathlib import Path

from fastmcp import Client
from fastmcp.exceptions import ToolError
from mcp import MCPError

API_URL, WRITER, READER = (os.environ[name] for name in ("MIRABASE_API_URL", "WRITER_KEY", "READER_KEY"))
FRIDAY = "# Lumen 2.0\n\nRelease date: Friday\n\n- [x] Changelog\n- [ ] Rollback test\n"


def body(result) -> dict:
    return json.loads(result.content[0].text)


class TeamContext(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        with socket.socket() as free:
            free.bind(("127.0.0.1", 0))
            port = free.getsockname()[1]
        env = {k: v for k, v in os.environ.items() if v not in (WRITER, READER) and k != "MIRABASE_API_KEY"}
        server = [sys.executable, str(Path(__file__).with_name("server.py"))]
        cls.server = subprocess.Popen(
            server, env=env | {"PORT": str(port)}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )
        cls.addClassCleanup(cls.server.wait)
        cls.addClassCleanup(cls.server.terminate)
        cls.url = f"http://127.0.0.1:{port}/mcp"
        for _ in range(150):
            with socket.socket() as probe:
                if probe.connect_ex(("127.0.0.1", port)) == 0:
                    return
            time.sleep(0.2)
        raise RuntimeError("server.py did not start")

    async def test_reader_gets_the_new_date_and_cannot_change_it(self):
        # "legacy" is the protocol with an initialize handshake, "auto" the 2026-07-28 one.
        for mode in ("legacy", "auto"):
            with self.subTest(mode=mode):
                await self.handoff(mode)

    async def handoff(self, mode):
        async with Client(self.url, auth=WRITER, mode=mode) as writer:
            seed = {"path": "/launch.md", "content": FRIDAY}
            old = await writer.call_tool("mira.files.read", {"path": "/launch.md"}, raise_on_error=False)
            if not old.is_error:
                seed["if_match"] = body(old)["version_id"]
            # The reader lists just before the writer writes: its shorter list must not hide the write tools.
            async with Client(self.url, auth=READER, mode=mode) as reader:
                tools = {tool.name for tool in await reader.list_tools()}
            self.assertLessEqual({"release_status", "move_release", "mira.files.read"}, tools)
            self.assertNotIn("mira.files.write", tools)
            await writer.call_tool("mira.files.write", seed)
            friday = body(await writer.call_tool("release_status"))
            self.assertEqual((friday["release_date"], friday["open_items"]), ("Friday", ["Rollback test"]))
            monday = body(await writer.call_tool("move_release", {"date": "Monday"}))
            self.assertNotEqual(monday["version_id"], friday["version_id"])
            saved = body(await writer.call_tool("mira.files.read", {"path": "/launch.md"}))
            for date in ("", " \n", "Tuesday\n- [ ] Injected", "Tuesday\rInjected"):
                with self.assertRaisesRegex(ToolError, "date must be one line of text"):
                    await writer.call_tool("move_release", {"date": date})
                now = body(await writer.call_tool("mira.files.read", {"path": "/launch.md"}))
                self.assertEqual((now["text"], now["version_id"]), (saved["text"], monday["version_id"]))

        async with Client(self.url, auth=READER, mode=mode) as reader:
            status = body(await reader.call_tool("release_status"))
            self.assertEqual((status["release_date"], status["version_id"]), ("Monday", monday["version_id"]))
            with self.assertRaisesRegex(ToolError, "Missing required capability: knowledge:write"):
                await reader.call_tool("move_release", {"date": "Tuesday"})
            with self.assertRaises(ToolError):  # not in the reader's list, so FastMCP does not know the tool
                await reader.call_tool("mira.files.write", seed)
            self.assertEqual(body(await reader.call_tool("release_status")), status)

    async def test_mirabase_refuses_the_reader_without_the_proxy_too(self):
        async with Client(f"{API_URL}/mcp", auth=READER) as reader:
            result = await reader.call_tool("mira.files.write", {"path": "/x.md", "content": "x"}, raise_on_error=False)
        self.assertTrue(result.is_error)
        self.assertEqual(result.meta["dev.mirabase/error"]["status"], 403)

    async def test_each_call_arrives_with_the_key_of_its_caller(self):
        async def principal(url, key):
            async with Client(url, auth=key) as client:
                return body(await client.call_tool("mira.whoami"))["principal"]["id"]

        direct = [await principal(f"{API_URL}/mcp", key) for key in (WRITER, READER)]
        self.assertNotEqual(*direct)
        through = await asyncio.gather(*(principal(self.url, key) for key in (WRITER, READER) * 4))
        self.assertEqual(through, direct * 4)

    async def test_no_key_and_a_wrong_key_get_nothing(self):
        for key in (None, "not-a-key"):
            with self.subTest(key=key):
                async with Client(self.url, auth=key) as client:
                    with self.assertRaises(MCPError):
                        await client.list_tools()
                    with self.assertRaises(MCPError):
                        await client.call_tool("release_status")


if __name__ == "__main__":
    unittest.main()
