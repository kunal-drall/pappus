"""webhooks.verify: Pappus-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">."""

import hashlib
import hmac
import json
import time
import unittest
from unittest import mock

import support  # noqa: F401  (puts src/ on sys.path)

import pappus
from pappus import Pappus, PappusError, WebhookSignatureError, webhooks

SECRET = "whsec_test_5f2b9c0e7d"
EVENT = {
    "id": "evt_1",
    "type": "payment.succeeded",
    "created": "2026-12-27T10:00:00.000Z",
    "mode": "test",
    "apiVersion": "2026-12-01",
    "data": {"hash": "a" * 64, "amount": "100.0000000"},
}
BODY = json.dumps(EVENT, separators=(",", ":")).encode("utf-8")


def v1(body: bytes, timestamp: int, secret: str = SECRET) -> str:
    """The scheme, computed independently of the SDK."""
    message = f"{timestamp}.{body.decode('utf-8')}".encode("utf-8")
    return hmac.new(secret.encode("utf-8"), message, hashlib.sha256).hexdigest()


def header(body: bytes = BODY, timestamp: int = 0, secret: str = SECRET) -> str:
    timestamp = timestamp or int(time.time())
    return f"t={timestamp},v1={v1(body, timestamp, secret)}"


class VerifyTest(unittest.TestCase):
    def assertRefused(self, payload, signature_header, secret=SECRET, **kwargs) -> WebhookSignatureError:
        with self.assertRaises(WebhookSignatureError) as caught:
            webhooks.verify(payload, signature_header, secret, **kwargs)
        error = caught.exception
        self.assertIsInstance(error, PappusError)
        self.assertEqual((error.code, error.status), ("INVALID_WEBHOOK_SIGNATURE", 0))
        return error

    def test_a_valid_signature_returns_the_event(self) -> None:
        event = webhooks.verify(BODY, header(), SECRET)
        self.assertEqual(event, EVENT)
        self.assertEqual(event["apiVersion"], "2026-12-01")

    def test_bytes_and_str_payloads_verify_alike(self) -> None:
        signature = header()
        self.assertEqual(webhooks.verify(BODY, signature, SECRET), webhooks.verify(BODY.decode("utf-8"), signature, SECRET))
        self.assertEqual(webhooks.verify(bytearray(BODY), signature, SECRET), EVENT)
        # Non-ASCII text signs as its UTF-8 bytes.
        body = json.dumps(dict(EVENT, data={"memo": "pago São Paulo €"}), ensure_ascii=False).encode("utf-8")
        signature = header(body)
        self.assertEqual(webhooks.verify(body.decode("utf-8"), signature, SECRET)["data"]["memo"], "pago São Paulo €")

    def test_the_whole_secret_including_its_prefix_is_the_key(self) -> None:
        timestamp = int(time.time())
        without_prefix = f"t={timestamp},v1={v1(BODY, timestamp, SECRET[len('whsec_'):])}"
        self.assertRefused(BODY, without_prefix)

    def test_a_wrong_secret_is_refused(self) -> None:
        error = self.assertRefused(BODY, header(), "whsec_some_other_secret")
        self.assertIn("matches", error.message)

    def test_a_tampered_body_is_refused(self) -> None:
        tampered = BODY.replace(b"100.0000000", b"900.0000000")
        self.assertRefused(tampered, header())
        self.assertRefused(BODY + b" ", header())  # even whitespace counts

    def test_a_tampered_timestamp_is_refused(self) -> None:
        timestamp = int(time.time())
        self.assertRefused(BODY, f"t={timestamp + 1},v1={v1(BODY, timestamp)}")

    def test_an_old_or_future_timestamp_is_refused(self) -> None:
        now = int(time.time())
        error = self.assertRefused(BODY, header(timestamp=now - 301))
        self.assertIn("old", error.message)
        self.assertEqual(error.details, {"timestamp": now - 301, "tolerance": 300})
        self.assertIn("future", self.assertRefused(BODY, header(timestamp=now + 400)).message)
        # Within the tolerance, a custom tolerance, or no time check at all.
        self.assertEqual(webhooks.verify(BODY, header(timestamp=now - 200), SECRET), EVENT)
        self.assertEqual(webhooks.verify(BODY, header(timestamp=now - 301), SECRET, tolerance=600), EVENT)
        self.assertEqual(webhooks.verify(BODY, header(timestamp=1_600_000_000), SECRET, tolerance=None), EVENT)
        self.assertRefused(BODY, header(timestamp=now - 61), tolerance=60)

    def test_the_clock_is_read_at_verify_time(self) -> None:
        signed_at = 1_800_000_000
        signature = header(timestamp=signed_at)
        with mock.patch("pappus.webhooks.time.time", return_value=signed_at + 300):
            self.assertEqual(webhooks.verify(BODY, signature, SECRET), EVENT)
        with mock.patch("pappus.webhooks.time.time", return_value=signed_at + 301):
            self.assertRefused(BODY, signature)

    def test_any_of_several_v1_signatures_may_match(self) -> None:
        timestamp = int(time.time())
        old, new = "whsec_old_secret", "whsec_new_secret"
        rotating = f"t={timestamp},v1={v1(BODY, timestamp, old)},v1={v1(BODY, timestamp, new)}"
        self.assertEqual(webhooks.verify(BODY, rotating, old), EVENT)
        self.assertEqual(webhooks.verify(BODY, rotating, new), EVENT)
        self.assertRefused(BODY, rotating, "whsec_third_secret")
        spaced = f"t={timestamp}, v1=deadbeef, v0=ignored, v1={v1(BODY, timestamp)}"
        self.assertEqual(webhooks.verify(BODY, spaced, SECRET), EVENT)

    def test_compares_in_constant_time(self) -> None:
        with mock.patch("pappus.webhooks.hmac.compare_digest", wraps=hmac.compare_digest) as compare:
            webhooks.verify(BODY, f"t={int(time.time())},v1=00,v1={v1(BODY, int(time.time()))}", SECRET)
        self.assertEqual(compare.call_count, 2, "every candidate is compared")

    def test_missing_or_malformed_headers_are_refused(self) -> None:
        timestamp = int(time.time())
        signature = v1(BODY, timestamp)
        self.assertIn("no Pappus-Signature", self.assertRefused(BODY, None).message)  # type: ignore[arg-type]
        self.assertRefused(BODY, "")
        for bad in (
            f"v1={signature}",
            f"t={timestamp}",
            f"t={timestamp},v0={signature}",
            f"t=abc,v1={signature}",
            f"t=-1,v1={signature}",
            f"t={timestamp},t={timestamp},v1={signature}",
            f"t={timestamp};v1={signature}",
            signature,
        ):
            self.assertIn("malformed", self.assertRefused(BODY, bad).message, bad)

    def test_wrong_argument_types_are_invalid_arguments(self) -> None:
        for args in ((EVENT, header(), SECRET), (BODY, header(), ""), (BODY, header(), None), (BODY, header(), SECRET, -1)):
            with self.assertRaises(PappusError, msg=repr(args[0])[:20]) as caught:
                webhooks.verify(*args)  # type: ignore[arg-type]
            self.assertNotIsInstance(caught.exception, WebhookSignatureError)
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")

    def test_a_signed_payload_that_is_not_a_json_object_is_refused(self) -> None:
        for body in (b"not json", b"[1,2]"):
            with self.assertRaises(PappusError) as caught:
                webhooks.verify(body, header(body), SECRET)
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")

    def test_sign_produces_a_header_verify_accepts(self) -> None:
        signature = webhooks.sign(BODY, SECRET, timestamp=1_800_000_000)
        self.assertEqual(signature, f"t=1800000000,v1={v1(BODY, 1_800_000_000)}")
        self.assertEqual(webhooks.verify(BODY, webhooks.sign(BODY, SECRET), SECRET), EVENT)

    def test_available_on_the_module_the_package_and_a_client(self) -> None:
        self.assertIs(pappus.webhooks.verify, webhooks.verify)
        client = Pappus()
        self.assertEqual(client.webhooks.verify(BODY, header(), SECRET), EVENT)
        self.assertEqual(client.webhooks.SIGNATURE_HEADER, "Pappus-Signature")
        self.assertEqual(
            webhooks.EVENT_TYPES,
            {
                "payment.succeeded", "payment.failed", "payment.expired", "account.created", "agent.added",
                "agent.removed", "agent.revoked_all", "agent.refused", "account.owner_rotated",
                "account.swaps_set", "swap.succeeded",
                "transfer.succeeded", "grant.approved", "grant.expired", "deposit.completed",
                "cashout.awaiting_payment", "cashout.completed", "cashout.failed", "ping",
            },
        )


if __name__ == "__main__":
    unittest.main()
