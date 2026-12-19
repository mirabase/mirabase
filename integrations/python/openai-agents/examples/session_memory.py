"""Store a conversation in Mirabase and read it back with MirabaseSession.

No model call is made, so no OpenAI key is needed: the turns below are
written straight to the session, the way the Agents SDK would store them
after a run. Run it twice - the second run reads the same turns back from
Mirabase instead of storing them again.

    pip install mirabase-openai-agents
    MIRABASE_API_KEY=... MIRABASE_SPACE_ID=... python examples/session_memory.py
"""

import asyncio
import os

from mirabase import Mirabase
from mirabase_openai_agents import MirabaseSession

TURNS = [
    {"role": "user", "content": "My favourite colour is teal."},
    {"role": "assistant", "content": "Noted - teal it is."},
    {"role": "user", "content": "What is my favourite colour?"},
    {"role": "assistant", "content": "Teal."},
]


async def main() -> None:
    api_key = os.environ.get("MIRABASE_API_KEY")
    space_id = os.environ.get("MIRABASE_SPACE_ID")
    if not api_key or not space_id:
        print("Set MIRABASE_API_KEY and MIRABASE_SPACE_ID first.")
        return

    space = Mirabase(api_key=api_key).space(space_id)
    session = MirabaseSession(space, "example-chat")

    items = await session.get_items()
    if items:
        print("Read back from Mirabase:")
    else:
        await session.add_items(TURNS)
        items = await session.get_items()
        print("Stored in Mirabase:")

    for item in items:
        print(f"{item.get('role')}: {item.get('content')}")


if __name__ == "__main__":
    asyncio.run(main())
