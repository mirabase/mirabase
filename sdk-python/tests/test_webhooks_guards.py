from __future__ import annotations

import base64
import hashlib
import hmac
import json
import math
import unittest

from mirabase import (
    parse_billing_alert,
    parse_webhook,
    verify_standard_webhook,
    verify_webhook_signature,
)

BODY = '{"type":"space.changes"}'
SECRET = "whsec_test"
TIMESTAMP = 1_700_000_000
VALID_SIG = "c61dd2e85730e87bcc01da4f3def4257fa40c61c6e792a34051971ee140f7579"
VALID_HEADER = f"t={TIMESTAMP},v1={VALID_SIG}"


def _standard_fixture() -> tuple[str, dict[str, str], str, str]:
    key = bytes([3]) * 32
    secret = "whsec_" + base64.b64encode(key).decode("ascii")
    body = json.dumps({"type": "billing.alert", "alert": {"id": "bal_1", "kind": "debt"}})
    sig = base64.b64encode(hmac.new(key, f"bal_1.{TIMESTAMP}.{body}".encode("utf-8"), hashlib.sha256).digest()).decode(
        "ascii"
    )
    headers = {
        "webhook-id": "bal_1",
        "webhook-timestamp": str(TIMESTAMP),
        "webhook-signature": f"v1,{sig}",
    }
    return secret, headers, body, sig


class WebhookSignatureGuards(unittest.TestCase):
    def test_verify_webhook_signature_rejects_duplicate_timestamps(self) -> None:
        base = {"secret": SECRET, "body": BODY, "now_seconds": TIMESTAMP + 100}
        for header in (
            f"t={TIMESTAMP},t={TIMESTAMP},v1={VALID_SIG}",
            f"t={TIMESTAMP},t={TIMESTAMP + 1},v1={VALID_SIG}",
            f"t={TIMESTAMP},t=bad,v1={VALID_SIG}",
            f"t={TIMESTAMP},t=,v1={VALID_SIG}",
        ):
            with self.subTest(header=header):
                self.assertFalse(verify_webhook_signature(header=header, **base))
                with self.assertRaises(ValueError):
                    parse_webhook(header=header, **base)

    def test_verify_webhook_signature_rejects_whitespace_around_equals(self) -> None:
        base = {"secret": SECRET, "body": BODY, "now_seconds": TIMESTAMP + 100}
        for header in (
            f"t ={TIMESTAMP},v1={VALID_SIG}",
            f"t= {TIMESTAMP},v1={VALID_SIG}",
            f"t={TIMESTAMP},v1 ={VALID_SIG}",
            f"t={TIMESTAMP},v1= {VALID_SIG}",
            f"t={TIMESTAMP}=extra,v1={VALID_SIG}",
            f"t={TIMESTAMP},v1={VALID_SIG}=extra",
        ):
            with self.subTest(header=header):
                self.assertFalse(verify_webhook_signature(header=header, **base))

        for header in (
            f"t={TIMESTAMP}, v1={VALID_SIG}",
            f" t={TIMESTAMP} , v1={VALID_SIG} ",
        ):
            with self.subTest(header=header):
                self.assertTrue(verify_webhook_signature(header=header, **base))

    def test_verify_webhook_signature_rejects_negative_and_non_finite_tolerance(self) -> None:
        expired = {"secret": SECRET, "header": VALID_HEADER, "body": BODY, "now_seconds": TIMESTAMP + 500}
        fresh = {"secret": SECRET, "header": VALID_HEADER, "body": BODY, "now_seconds": TIMESTAMP}
        for tolerance in (math.nan, math.inf, -math.inf, -1, -0.1):
            with self.subTest(tolerance=tolerance):
                self.assertFalse(verify_webhook_signature(tolerance_seconds=tolerance, **expired))
                self.assertFalse(verify_webhook_signature(tolerance_seconds=tolerance, **fresh))
                with self.assertRaises(ValueError):
                    parse_webhook(tolerance_seconds=tolerance, **expired)

    def test_verify_webhook_signature_rejects_non_finite_now_seconds(self) -> None:
        base = {"secret": SECRET, "header": VALID_HEADER, "body": BODY}
        for now in (math.nan, math.inf, -math.inf):
            with self.subTest(now=now):
                self.assertFalse(verify_webhook_signature(now_seconds=now, **base))
                with self.assertRaises(ValueError):
                    parse_webhook(now_seconds=now, **base)

    def test_verify_webhook_signature_preserves_zero_and_boundary_tolerance(self) -> None:
        base = {"secret": SECRET, "header": VALID_HEADER, "body": BODY}
        self.assertTrue(verify_webhook_signature(tolerance_seconds=0, now_seconds=TIMESTAMP, **base))
        self.assertFalse(verify_webhook_signature(tolerance_seconds=0, now_seconds=TIMESTAMP + 1, **base))
        self.assertTrue(verify_webhook_signature(tolerance_seconds=300, now_seconds=TIMESTAMP + 300, **base))
        self.assertFalse(verify_webhook_signature(tolerance_seconds=300, now_seconds=TIMESTAMP + 301, **base))

    def test_verify_webhook_signature_accepts_key_rotation(self) -> None:
        other = "0" * 64
        base = {"secret": SECRET, "body": BODY, "now_seconds": TIMESTAMP + 100}
        self.assertTrue(verify_webhook_signature(header=f"t={TIMESTAMP},v1={other},v1={VALID_SIG}", **base))
        self.assertTrue(verify_webhook_signature(header=f"t={TIMESTAMP},v1={VALID_SIG},v1={other}", **base))


class StandardWebhookGuards(unittest.TestCase):
    def test_verify_standard_webhook_rejects_negative_and_non_finite_tolerance(self) -> None:
        secret, headers, body, _ = _standard_fixture()
        expired = {"secret": secret, "headers": headers, "body": body, "now_seconds": TIMESTAMP + 500}
        fresh = {"secret": secret, "headers": headers, "body": body, "now_seconds": TIMESTAMP}
        for tolerance in (math.nan, math.inf, -math.inf, -1, -0.1):
            with self.subTest(tolerance=tolerance):
                self.assertFalse(verify_standard_webhook(tolerance_seconds=tolerance, **expired))
                self.assertFalse(verify_standard_webhook(tolerance_seconds=tolerance, **fresh))
                with self.assertRaises(ValueError):
                    parse_billing_alert(tolerance_seconds=tolerance, **expired)

    def test_verify_standard_webhook_rejects_non_finite_now_seconds(self) -> None:
        secret, headers, body, _ = _standard_fixture()
        base = {"secret": secret, "headers": headers, "body": body}
        for now in (math.nan, math.inf, -math.inf):
            with self.subTest(now=now):
                self.assertFalse(verify_standard_webhook(now_seconds=now, **base))
                with self.assertRaises(ValueError):
                    parse_billing_alert(now_seconds=now, **base)

    def test_verify_standard_webhook_rejects_trailing_comma_and_preserves_zero_tolerance(self) -> None:
        secret, headers, body, sig = _standard_fixture()
        bad_headers = {**headers, "webhook-signature": f"v1,{sig},extra"}
        self.assertFalse(verify_standard_webhook(secret=secret, headers=bad_headers, body=body, now_seconds=TIMESTAMP))
        self.assertTrue(
            verify_standard_webhook(secret=secret, headers=headers, body=body, tolerance_seconds=0, now_seconds=TIMESTAMP)
        )
        self.assertFalse(
            verify_standard_webhook(
                secret=secret, headers=headers, body=body, tolerance_seconds=0, now_seconds=TIMESTAMP + 1
            )
        )


if __name__ == "__main__":
    unittest.main()
