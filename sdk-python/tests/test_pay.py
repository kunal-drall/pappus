"""pay(): quote -> payment from the quote id -> sign -> submit -> wait, against a mock API."""

import unittest
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Tuple

from support import Call, MockApi, envelope, json_reply

from pappus import PappusError

SOURCE = "GB3YACMMNOG3BSSJAMHBKRHVNBOJG3NF443RZPSIODWEIKUDOAZJUV72"
DESTINATION = "GBLDJJBULYAMEC5KLECZFM7K6DDC7RRWXT4TRS5M2GIOSVBRNZCMHMUG"
UNSIGNED_HASH = "a" * 64
SUBMITTED_HASH = "b" * 64
PASSPHRASE = "Test SDF Network ; September 2015"


def iso(seconds_from_now: float) -> str:
    moment = datetime.now(timezone.utc) + timedelta(seconds=seconds_from_now)
    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


QUOTE_OK: Dict[str, Any] = {
    "network": "testnet",
    "from": {"code": "USDC", "issuer": "GUSDC"},
    "to": {"code": "EURC", "issuer": "GEURC"},
    "amountIn": "100.0000000",
    "fee": {"bps": 0, "amount": "0.0000000", "asset": "USDC"},
    "netIn": "100.0000000",
    "toleranceBps": 50,
    "verdict": "ok",
    "reason": None,
    "minOut": "92.9000000",
    "best": None,
    "routes": [],
    "maxSafe": None,
    "id": "q1.payload.mac",
    "quotedAt": iso(0),
    "expiresAt": iso(60),
}


def payment_json(expires_in: float = 120) -> Dict[str, Any]:
    return {
        "network": "testnet",
        "networkPassphrase": PASSPHRASE,
        "xdr": "UNSIGNED-XDR",
        "hash": UNSIGNED_HASH,
        "destMin": "92.9000000",
        "expectedOut": "93.3000000",
        "expiresAt": iso(expires_in),
        "quoteId": "q1.payload.mac",
        "quote": None,
        "next": "Sign the xdr with the source account, then POST it to /v1/transactions.",
    }


def transaction_json(tx_hash: str, successful: bool = True) -> Dict[str, Any]:
    return {
        "network": "testnet",
        "hash": tx_hash,
        "successful": successful,
        "ledger": 1234,
        "createdAt": iso(0),
        "feeCharged": "100",
        "memo": "invoice 42",
        "explorer": f"https://stellar.expert/explorer/testnet/tx/{tx_hash}",
    }


def happy(call: Call, index: int):
    if call.path == "/v1/quotes":
        return json_reply(200, QUOTE_OK)
    if call.path == "/v1/payments":
        return json_reply(200, payment_json())
    if call.path == "/v1/transactions":
        return json_reply(200, {"network": "testnet", "hash": SUBMITTED_HASH, "ledger": 1234, "successful": True, "explorer": "x"})
    if call.path == f"/v1/transactions/{SUBMITTED_HASH}":
        return json_reply(200, transaction_json(SUBMITTED_HASH))
    return json_reply(404, envelope("NOT_FOUND"))


class RecordingSigner:
    def __init__(self, result: Any = "SIGNED-XDR") -> None:
        self.result = result
        self.calls: List[Tuple[str, str]] = []

    def __call__(self, xdr: str, network_passphrase: str) -> Any:
        self.calls.append((xdr, network_passphrase))
        if isinstance(self.result, BaseException):
            raise self.result
        return self.result


def pay(api: MockApi, signer: Any, **params: Any):
    args: Dict[str, Any] = {"from_": "USDC", "to": "EURC", "amount": "100", "source": SOURCE, "signer": signer}
    args.update(params)
    options = args.pop("client_options", {})
    return api.client(**options).pay(**args)


class PayTest(unittest.TestCase):
    def test_runs_the_steps_in_order(self) -> None:
        signer = RecordingSigner()
        with MockApi(happy) as api:
            result = pay(api, signer, destination=DESTINATION, memo="invoice 42")

        self.assertEqual(
            [f"{call.method} {call.path}" for call in api.calls],
            ["POST /v1/quotes", "POST /v1/payments", "POST /v1/transactions", f"GET /v1/transactions/{SUBMITTED_HASH}"],
        )
        quote_call, payment_call, submit_call, lookup = api.calls
        self.assertEqual(quote_call.json(), {"network": "testnet", "from": "USDC", "to": "EURC", "amount": "100"})
        self.assertEqual(
            payment_call.json(),
            {"quoteId": "q1.payload.mac", "source": SOURCE, "destination": DESTINATION, "memo": "invoice 42"},
        )
        self.assertEqual(signer.calls, [("UNSIGNED-XDR", PASSPHRASE)])
        self.assertEqual(submit_call.json(), {"network": "testnet", "xdr": "SIGNED-XDR"})
        self.assertEqual(lookup.param("network"), "testnet")
        keys = [call.headers["idempotency-key"] for call in api.posts()]
        self.assertEqual(len(set(keys)), 3, "each POST has its own key")

        self.assertEqual(result["hash"], SUBMITTED_HASH, "the hash the server submitted")
        self.assertEqual(result["explorer"], f"https://stellar.expert/explorer/testnet/tx/{SUBMITTED_HASH}")
        self.assertTrue(result["transaction"]["successful"])
        self.assertEqual(result["quote"]["id"], "q1.payload.mac")
        self.assertEqual(result["payment"]["destMin"], "92.9000000")
        self.assertEqual(result["submission"]["ledger"], 1234)
        self.assertEqual(result["quote"].last_response.request_id, "req_fake200")

    def test_derives_a_key_per_step_from_the_idempotency_key(self) -> None:
        with MockApi(happy) as api:
            pay(api, RecordingSigner(), idempotency_key="order-42")
            pay(api, RecordingSigner(), idempotency_key="order-42")
        keys = [call.headers["idempotency-key"] for call in api.posts()]
        self.assertEqual(keys, ["order-42.quote", "order-42.payment", "order-42.submit"] * 2)

    def test_a_refused_quote_raises_its_verdict_and_signs_nothing(self) -> None:
        reason = "Best route pays 870 ARS, 9.00% below the oracle reference; the floor is 950 ARS"
        refused = dict(QUOTE_OK, verdict="no_safe_route", reason=reason, id=None, expiresAt=None,
                       maxSafe={"amount": "60.0000000", "atLeast": False})
        signer = RecordingSigner()
        with MockApi(lambda call, i: json_reply(200, refused)) as api:
            with self.assertRaises(PappusError) as caught:
                pay(api, signer, to="ARS", amount="1000")
        error = caught.exception
        self.assertEqual((error.code, error.status, error.message), ("NO_SAFE_ROUTE", 422, reason))
        self.assertEqual(error.request_id, "req_fake200")
        self.assertEqual(error.details["verdict"], "no_safe_route")
        self.assertEqual(error.details["maxSafe"], {"amount": "60.0000000", "atLeast": False})
        self.assertEqual(error.details["quote"]["reason"], reason)
        self.assertEqual(len(api.calls), 1, "no payment is built")
        self.assertEqual(signer.calls, [])

    def test_finds_the_transaction_by_hash_when_submit_is_ambiguous(self) -> None:
        lookups = []

        def responder(call, i):
            if call.path == "/v1/transactions":
                return json_reply(503, envelope("INTERNAL"))
            if call.path == f"/v1/transactions/{UNSIGNED_HASH}":
                lookups.append(i)
                return json_reply(404, envelope("NOT_FOUND")) if len(lookups) == 1 else json_reply(200, transaction_json(UNSIGNED_HASH))
            return happy(call, i)

        with MockApi(responder) as api:
            result = pay(api, RecordingSigner(), client_options={"max_retries": 0})
        self.assertIsNone(result["submission"])
        self.assertEqual(result["hash"], UNSIGNED_HASH)
        self.assertEqual(result["transaction"]["ledger"], 1234)
        self.assertEqual(len(lookups), 2)
        self.assertEqual(api.sleeps, [2.0], "polls every 2 s")

    def test_an_ambiguous_submit_that_never_lands_is_a_wait_timeout(self) -> None:
        def responder(call, i):
            if call.path == "/v1/payments":
                return json_reply(200, payment_json(expires_in=-60))
            if call.path == "/v1/transactions":
                return json_reply(503, envelope("INTERNAL"))
            if call.path.startswith("/v1/transactions/"):
                return json_reply(404, envelope("NOT_FOUND"))
            return happy(call, i)

        with MockApi(responder) as api:
            with self.assertRaises(PappusError) as caught:
                pay(api, RecordingSigner(), wait_timeout=0, client_options={"max_retries": 0})
        error = caught.exception
        self.assertEqual(error.code, "WAIT_TIMEOUT")
        self.assertTrue(error.details["expired"])
        self.assertIn("it has expired, so it was not paid", error.message)
        self.assertEqual(error.details["submitError"].code, "INTERNAL")
        self.assertIs(error.__cause__, error.details["submitError"])

    def test_a_definite_submit_refusal_is_raised_as_is(self) -> None:
        refusal = envelope("TRANSACTION_FAILED", {"hash": UNSIGNED_HASH, "explorer": "x", "resultCodes": {"transaction": "tx_failed"}})

        def responder(call, i):
            return json_reply(400, refusal) if call.path == "/v1/transactions" else happy(call, i)

        with MockApi(responder) as api:
            with self.assertRaises(PappusError) as caught:
                pay(api, RecordingSigner())
        self.assertEqual(caught.exception.code, "TRANSACTION_FAILED")
        self.assertFalse(any(call.method == "GET" for call in api.calls), "no lookup after a definite refusal")

    def test_a_failed_transaction_in_the_ledger_raises(self) -> None:
        def responder(call, i):
            if call.path == f"/v1/transactions/{SUBMITTED_HASH}":
                return json_reply(200, transaction_json(SUBMITTED_HASH, successful=False))
            return happy(call, i)

        with MockApi(responder) as api:
            with self.assertRaises(PappusError) as caught:
                pay(api, RecordingSigner())
        self.assertEqual((caught.exception.code, caught.exception.status), ("TRANSACTION_FAILED", 422))
        self.assertEqual(caught.exception.details["hash"], SUBMITTED_HASH)

    def test_signer_failures_are_signer_errors_and_nothing_is_submitted(self) -> None:
        declined = RuntimeError("User declined access")
        for result in (declined, "", None, b"SIGNED"):
            with MockApi(happy) as api:
                with self.assertRaises(PappusError, msg=repr(result)) as caught:
                    pay(api, RecordingSigner(result))
            self.assertEqual(caught.exception.code, "SIGNER_ERROR")
            self.assertEqual([call.path for call in api.calls], ["/v1/quotes", "/v1/payments"])
            if result is declined:
                self.assertIn("User declined access", caught.exception.message)
                self.assertIs(caught.exception.__cause__, declined)

    def test_checks_arguments_before_calling_the_api(self) -> None:
        with MockApi(happy) as api:
            cases: List[Tuple[Dict[str, Any], str]] = [
                ({"signer": "not callable"}, "INVALID_ARGUMENT"),
                ({"source": ""}, "INVALID_ARGUMENT"),
                ({"amount": 100.0}, "INVALID_AMOUNT"),
                ({"amount": "1e5"}, "INVALID_AMOUNT"),
            ]
            for params, code in cases:
                args = dict(params)
                signer = args.pop("signer", RecordingSigner())
                with self.assertRaises(PappusError, msg=str(params)) as caught:
                    pay(api, signer, **args)
                self.assertEqual(caught.exception.code, code, params)
        self.assertEqual(api.calls, [])


if __name__ == "__main__":
    unittest.main()
