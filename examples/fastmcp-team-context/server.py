"""A team MCP server: Mirabase's own tools, plus two for the team's release file.

It holds no Mirabase key. Each caller sends its own as `Authorization: Bearer ...`, FastMCP's ProxyClient forwards that
header, and Mirabase decides what the key may do.
"""

import json
import os
import re

from fastmcp import FastMCP
from fastmcp.exceptions import ToolError
from fastmcp.server.providers.proxy import ProxyClient, ProxyProvider

MIRABASE_MCP = os.environ["MIRABASE_API_URL"].rstrip("/") + "/mcp?toolsets=core,history"
RELEASE_FILE = "/launch.md"
DATE_LINE = re.compile(r"^Release date: (.+)$", re.MULTILINE)


def mirabase() -> ProxyClient:
    """A new connection to Mirabase that carries the current caller's headers. Never share one between callers."""
    return ProxyClient(MIRABASE_MCP)


# Do not pass `auth=` here: FastMCP then stops forwarding Authorization, because that token was issued for this server.
mcp = FastMCP("team-context")
# Report a missing or refused key. The default, "warn", logs it here and lists the two team tools alone.
mcp.provider_error_strategy = "raise"

# cache_ttl=0: the cached tool list is shared by all callers, and Mirabase lists fewer tools to a read-only key. With
# the default of 300 seconds, a writer's call fails with "Unknown tool" after a reader has listed the tools.
mcp.add_provider(ProxyProvider(mirabase, cache_ttl=0))


async def read_release(client: ProxyClient) -> tuple[str, str, str]:
    """The release file's text, its release date and the version they come from."""
    result = await client.call_tool("mira.files.read", {"path": RELEASE_FILE})
    file = json.loads(result.content[0].text)
    date = DATE_LINE.search(file["text"])
    if not date:
        raise ToolError(f"{RELEASE_FILE} has no 'Release date:' line")
    return file["text"], date[1], file["version_id"]


@mcp.tool
async def release_status() -> dict:
    """The release date, the checklist items still open, and the file version they come from."""
    async with mirabase() as client:
        text, date, version = await read_release(client)
    open_items = re.findall(r"^- \[ \] (.+)$", text, re.MULTILINE)
    return {"release_date": date, "open_items": open_items, "path": RELEASE_FILE, "version_id": version}


@mcp.tool
async def move_release(date: str) -> dict:
    """Change the release date. Needs a key that can write."""
    date = date.strip()
    if date.splitlines() != [date]:  # empty, or more than one line
        raise ToolError("date must be one line of text")
    async with mirabase() as client:
        _, old, version = await read_release(client)
        edit = {"old_text": f"Release date: {old}", "new_text": f"Release date: {date}"}
        # if_match: refuse the edit if someone saved a newer version after the read above.
        await client.call_tool("mira.files.edit", {"path": RELEASE_FILE, "edits": [edit], "if_match": version})
        _, new, version = await read_release(client)
    return {"release_date": new, "path": RELEASE_FILE, "version_id": version}


if __name__ == "__main__":
    mcp.run(transport="http", host="127.0.0.1", port=int(os.environ.get("PORT", "8765")))
