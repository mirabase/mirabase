"""Citation ids that name their source: what is asked for, what is accepted, and what is taken out of a stored reply."""

from __future__ import annotations

import asyncio
import unittest
from typing import Any

from fake_server import FakeServer
from mirabase import AsyncMirabase, Mirabase, RequestOptions
from mirabase._citations import citation_labels, prefer_source_citations, without_citation_marks
from test_llm import Base, FakeOpenAI, ask, chat_reply, pack

SEARCH = "/v2/retrieval/search"
CONTEXT = "/v2/retrieval/context"
ANSWER = "/v2/retrieval/answer"
ITEMS = "/v2/spaces/spc_default/knowledge/items"
FEEDBACK = "/v2/retrieval/context/pack_1/feedback"
FINAL = {"answer": "Friday [f1].", "status": "answered", "citations": [], "partial": False, "pack_id": "pack_1"}


class Asked(unittest.TestCase):
    def setUp(self) -> None:
        self.server = FakeServer()
        self.addCleanup(self.server.stop)
        self.server.with_default_space()
        self.server.route("POST", SEARCH, {"json": {"data": [], "trace_id": "t", "partial": False}})
        self.server.route("POST", CONTEXT, {"json": {"pack_id": "pack_1", "items": []}})
        self.server.route("POST", ANSWER, {"json": FINAL})
        self.server.route("GET", ITEMS, {"json": {"data": [], "truncated": False}})
        self.server.route("POST", FEEDBACK, {"json": {"pack_id": "pack_1", "recorded": 3}})

    def prefer(self, method: str, path: str) -> list[str | None]:
        return [request.headers.get("Prefer") for request in self.server.to(method, path)]

    def test_every_retrieval_call_asks_for_ids_by_source_and_a_callers_own_choice_wins(self) -> None:
        with Mirabase(api_key="mb_live_test", base_url=self.server.url, sleep=lambda _: None) as mb:
            mb.search("When?")
            mb.search("When?", options=RequestOptions(headers={"prefer": "citations=sequence"}))
            mb.context("When?")
            mb.context("When?", options=RequestOptions(headers={"prefer": "wait=5"}))
            mb.answer("When?")
            mb.knowledge.items(query="When?")
        self.assertEqual(self.prefer("POST", SEARCH), ["citations=source", "citations=sequence"])
        self.assertEqual(self.prefer("POST", CONTEXT), ["citations=source", "wait=5, citations=source"])
        self.assertEqual(self.prefer("POST", ANSWER), ["citations=source"])
        self.assertEqual(self.prefer("GET", ITEMS), ["citations=source"])
        # A service released before this refuses a body field it does not know, so the choice is never in the body.
        self.assertTrue(all(b"citations" not in request.body for request in self.server.requests))

    def test_the_async_client_asks_the_same(self) -> None:
        async def run() -> None:
            async with AsyncMirabase(api_key="mb_live_test", base_url=self.server.url) as mb:
                await mb.search("When?")
                await mb.answer("When?")

        asyncio.run(run())
        self.assertEqual(self.prefer("POST", SEARCH) + self.prefer("POST", ANSWER), ["citations=source"] * 2)

    def test_feedback_sends_the_ids_it_is_given_new_and_old(self) -> None:
        with Mirabase(api_key="mb_live_test", base_url=self.server.url, sleep=lambda _: None) as mb:
            mb.context.feedback("pack_1", ["f1", "m2", "c3"])
        self.assertIn(b'"f1","m2","c3"', self.server.to("POST", FEEDBACK)[0].body.replace(b" ", b""))

    def test_header_names_are_not_case_sensitive(self) -> None:
        self.assertEqual(prefer_source_citations({"PREFER": "Citations=sequence", "X": "1"}), {"X": "1", "Prefer": "Citations=sequence"})


def held(items: list[dict[str, Any]], view: int = 0, for_task: int = 0) -> dict[str, Any]:
    lines = lambda count: {"sections": [{"kind": "fact", "text": f"Fact {index}"} for index in range(count)]}  # noqa: E731
    return {"items": items, "memory_view": lines(view), "memory_for_task": lines(for_task)}


class Stored(Base):
    def test_labels_of_items_and_of_memory_lines(self) -> None:
        self.assertEqual(citation_labels(held([{"citation_id": "f1"}, {"citation_id": "k1"}, {"citation_id": "m4"}], 2, 1)), ("f1", "k1", "m4", "m1", "m2", "m3", "t1"))
        self.assertEqual(citation_labels({"items": [{"citation_id": "c1"}]}), ("c1",))

    def test_a_unit_in_the_stored_text_or_the_question_is_not_a_memory_line(self) -> None:
        room = held([{"citation_id": "f1", "text": "Area [m2]: 45."}], 3)
        self.assertEqual(citation_labels(room), ("f1", "m1", "m3"))
        self.assertEqual(citation_labels(room, "And the flow in [m3]?"), ("f1", "m1"))

    def test_marks_of_each_source_are_removed_and_other_brackets_stay(self) -> None:
        known = ["f1", "k1", "m1"]
        self.assertEqual(without_citation_marks("Ship [f1], [k1, m1]. Press [f5], x[f1], [x64] and [c1].", known), "Ship,. Press [f5], x[f1], [x64] and [c1].")
        # An older service: only its own ids are marks.
        self.assertEqual(without_citation_marks("Friday [c1][t1], key [f5].", ["c1", "t1"]), "Friday, key [f5].")

    def test_the_stored_turn_keeps_units_and_loses_marks(self) -> None:
        self.server.queue("POST", CONTEXT, {"json": pack(items=[{"citation_id": "f1", "entry_id": "ent_9", "text": "Area [m2]: 45.", "source": "files"}], **{key: value for key, value in held([], 3).items() if key == "memory_view"})})
        openai = self.openai(FakeOpenAI(lambda _request: chat_reply("Area [m2] is 45, flow [m3] is 9 [f1][m1].")))
        openai.chat.completions.create(model="m", messages=[ask("Area, and the flow in [m3]?")])
        self.assertEqual(self.stored()[0][1], "assistant: Area [m2] is 45, flow [m3] is 9.")


if __name__ == "__main__":
    unittest.main()
