"""Runs all agents as separate processes. Offline by default; with MIRABASE_API_URL and MIRABASE_API_KEY, on that engine."""

import os
import sys
import unittest
from pathlib import Path

from mirabase import MirabasePreconditionFailedError

sys.path.insert(0, str(Path(__file__).parent.parent))

import handoff
import run


class HandoffTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.env = cls.enterClassContext(run.services())
        cls.steps = run.main(cls.env)
        os.environ.update({name: cls.env[name] for name in ("MIRABASE_API_URL", "MIRABASE_API_KEY", "MIRABASE_SPACE")})

    def test_the_engineer_gets_the_finding_and_the_version_of_the_researcher(self):
        research, plan, review = self.steps[:3]
        self.assertIn("Lumen supports idempotency keys", research)
        version = research.split("version ")[1].strip()
        self.assertIn(f"read /handoffs/payments/research.md, version {version}", plan)
        self.assertIn("Lumen supports idempotency keys", plan)
        self.assertTrue(review.startswith("reviewed: "), review)

    def test_new_research_sends_the_plan_back_until_it_is_written_again(self):
        self.assertIn("24 hours", self.steps[3])
        self.assertIn("send back: /handoffs/payments/research.md has changed", self.steps[4])
        self.assertIn("24 hours", self.steps[5])
        self.assertTrue(self.steps[6].startswith("reviewed: "), self.steps[6])

    def test_a_plan_with_windows_line_endings_keeps_its_research_reference(self):
        mb = handoff.space()
        research = handoff.read(mb, handoff.RESEARCH)
        body = "Use Lumen.\r\nKeep the same key.\r\n"
        text = f"Task: Retry\r\nBased on: {research.path}, version {research.version}\r\n\r\n{body}"
        mb.files.write(handoff.PLAN, text, if_match=handoff.read(mb, handoff.PLAN).version)
        plan = handoff.read(mb, handoff.PLAN)
        self.assertEqual(plan.based_on, (research.path, research.version))
        self.assertEqual(plan.text, body)
        self.assertTrue(run.agent(self.env, "reviewer").startswith("reviewed: "))

    def test_the_reviewer_sends_unverifiable_plans_back_without_a_model(self):
        mb = handoff.space()
        other = handoff.read(mb, "/sources/lumen.md")
        old_version = self.steps[0].split("version ")[1].strip()
        env = self.env.copy()
        env.pop("OPENAI_MODEL", None)  # A call to ask_model would fail.
        for case, header in {
            "missing": "Task: Retry\n\n",
            "malformed": f"Task: Retry\nBased on: {handoff.RESEARCH}\n\n",
            "wrong file": f"Task: Retry\nBased on: {other.path}, version {other.version}\n\n",
            "old version": f"Task: Retry\r\nBased on: {handoff.RESEARCH}, version {old_version}\r\n\r\n",
        }.items():
            with self.subTest(case=case):
                seen = handoff.read(mb, handoff.PLAN)
                mb.files.write(handoff.PLAN, header + "Old plan.", if_match=seen.version)
                self.assertIn(f"send back: {handoff.RESEARCH}", run.agent(env, "reviewer"))

    def test_an_agent_does_not_overwrite_a_version_it_has_not_seen(self):
        mb = handoff.space()
        seen = handoff.read(mb, handoff.PLAN)
        handoff.write(mb, handoff.PLAN, "Another task", "Written in between.", replaces=seen)
        for late in (seen, None):
            with self.assertRaises(MirabasePreconditionFailedError):
                handoff.write(mb, handoff.PLAN, "Late", "Too late.", replaces=late)
        self.assertIn("Written in between.", handoff.read(mb, handoff.PLAN).text)


if __name__ == "__main__":
    unittest.main()
