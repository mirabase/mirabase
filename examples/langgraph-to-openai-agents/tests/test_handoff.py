"""Runs all agents as separate processes. Offline by default; with MIRABASE_API_URL and MIRABASE_API_KEY, on that engine."""

import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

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

    def test_the_demo_keeps_a_source_created_after_its_read(self):
        mb = handoff.space()
        path = f"/sources/{uuid4().hex}.md"
        seen = handoff.read(mb, path)
        self.assertIsNone(seen)
        handoff.space().files.write(path, "Created in between.", create_only=True)
        with patch.object(handoff, "read", return_value=seen), self.assertRaises(MirabasePreconditionFailedError):
            run.write_source(mb, path, "Demo source.")
        self.assertEqual(handoff.read(mb, path).text, "Created in between.")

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
