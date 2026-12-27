"""The client against a local mock API: headers, retries, idempotency, errors, resources."""

import email.utils
import json
import pickle
import re
import socket
import time
import unittest
from typing import Any, Dict, List, Tuple

from support import Drop, MockApi, Slow, envelope, json_reply, text_reply

from pappus import VERSION, Pappus, PappusError, PappusObject, ResponseInfo

UUID4 = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
OK = lambda call, index: json_reply(200, {"ok": True})  # noqa: E731


def quote(client: Pappus, **options):
    return client.quotes.create(from_="USDC", to="EURC", amount="10", **options)


class HeadersTest(unittest.TestCase):
    def test_sends_bearer_key_user_agent_and_no_key_on_get(self) -> None:
        with MockApi(OK) as api:
            api.client(api_key="sk_test_abc").pairs.list()
            api.client().pairs.list()
        sent, anonymous = api.calls
        self.assertEqual(sent.method, "GET")
        self.assertEqual(sent.path, "/v1/pairs")
        self.assertEqual(sent.param("network"), "testnet")
        self.assertEqual(sent.headers["authorization"], "Bearer sk_test_abc")
        self.assertEqual(sent.headers["user-agent"], f"pappus-python/{VERSION}")
        self.assertEqual(sent.headers["x-pappus-client"], f"pappus-sdk-python/{VERSION}")
        self.assertEqual(sent.headers["accept"], "application/json")
        self.assertNotIn("idempotency-key", sent.headers, "GETs carry no Idempotency-Key")
        self.assertNotIn("authorization", anonymous.headers)

    def test_extra_headers_merge_and_the_key_wins_over_them(self) -> None:
        with MockApi(OK) as api:
            client = api.client(api_key="sk_test_abc", headers={"X-Team": "payments", "Authorization": "nope"})
            client.pulse.get(headers={"x-trace": "t-1", "X-Team": "override"})
        headers = api.calls[0].headers
        self.assertEqual(headers["x-team"], "override")
        self.assertEqual(headers["x-trace"], "t-1")
        self.assertEqual(headers["authorization"], "Bearer sk_test_abc")

    def test_api_key_is_not_in_repr(self) -> None:
        client = Pappus("sk_test_hidden", base_url="https://example.test///")
        self.assertEqual(client.base_url, "https://example.test")
        self.assertNotIn("sk_test_hidden", repr(client))


class IdempotencyTest(unittest.TestCase):
    def test_every_post_has_a_uuid_key_and_the_body_maps_from_(self) -> None:
        with MockApi(OK) as api:
            result = quote(api.client())
            second = quote(api.client())
        first_call, second_call = api.calls
        key = first_call.headers["idempotency-key"]
        self.assertRegex(key, UUID4)
        self.assertNotEqual(key, second_call.headers["idempotency-key"], "a fresh key per call")
        self.assertEqual(first_call.headers["content-type"], "application/json")
        self.assertEqual(first_call.json(), {"network": "testnet", "from": "USDC", "to": "EURC", "amount": "10"})
        self.assertIsInstance(result, PappusObject)
        self.assertEqual(result, {"ok": True})
        self.assertEqual(json.loads(json.dumps(result)), {"ok": True}, "last_response is not part of the data")
        self.assertEqual(result.last_response, ResponseInfo(200, "req_fake200", key, False))
        self.assertEqual(second.last_response.idempotency_key, second_call.headers["idempotency-key"])

    def test_own_key_is_sent_and_replays_are_flagged(self) -> None:
        with MockApi(lambda call, i: json_reply(200, {"ok": True}, {"idempotent-replayed": "true"})) as api:
            result = quote(api.client(), idempotency_key="order-42")
        self.assertEqual(api.calls[0].headers["idempotency-key"], "order-42")
        self.assertTrue(result.last_response.replayed)
        self.assertEqual(result.last_response.idempotency_key, "order-42")


class RetryTest(unittest.TestCase):
    def test_retries_503_with_backoff_reusing_key_and_body(self) -> None:
        responder = lambda call, i: json_reply(503, envelope("INTERNAL")) if i < 2 else json_reply(200, {"ok": True})  # noqa: E731
        with MockApi(responder) as api:
            result = quote(api.client())
        self.assertEqual(result, {"ok": True})
        self.assertEqual(len(api.calls), 3)
        self.assertEqual(len({call.headers["idempotency-key"] for call in api.calls}), 1, "one key across retries")
        self.assertEqual(len({call.body for call in api.calls}), 1, "the same body across retries")
        self.assertEqual(result.last_response.idempotency_key, api.calls[0].headers["idempotency-key"])
        self.assertEqual(len(api.sleeps), 2)
        self.assertTrue(0.25 <= api.sleeps[0] <= 0.5, api.sleeps)
        self.assertTrue(0.5 <= api.sleeps[1] <= 1.0, api.sleeps)

    def test_honours_retry_after_on_429(self) -> None:
        def responder(call, i):
            if i == 0:
                return json_reply(429, envelope("RATE_LIMITED", {"retryAfterSec": 2}), {"retry-after": "2"})
            return json_reply(200, {"ok": True})

        with MockApi(responder) as api:
            quote(api.client())
        self.assertEqual(len(api.calls), 2)
        self.assertEqual(api.sleeps, [2.0])
        self.assertEqual(api.calls[0].headers["idempotency-key"], api.calls[1].headers["idempotency-key"])

    def test_retry_after_as_http_date_and_from_the_body(self) -> None:
        later = email.utils.formatdate(time.time() + 5, usegmt=True)
        replies = [
            json_reply(503, envelope("RELAYER_UNAVAILABLE"), {"retry-after": later}),
            json_reply(503, envelope("RELAYER_UNAVAILABLE", {"retryAfterSec": 3})),
            json_reply(200, {"ok": True}),
        ]
        with MockApi(lambda call, i: replies[i]) as api:
            api.client().faucet.request(account="C")
        self.assertEqual(len(api.sleeps), 2)
        self.assertTrue(3.0 <= api.sleeps[0] <= 5.0, api.sleeps)
        self.assertEqual(api.sleeps[1], 3.0)

    def test_retries_idempotency_in_progress(self) -> None:
        def responder(call, i):
            if i == 0:
                return json_reply(409, envelope("IDEMPOTENCY_IN_PROGRESS", {"retryAfterSec": 1}), {"retry-after": "1"})
            return json_reply(200, {"ok": True}, {"idempotent-replayed": "true"})

        with MockApi(responder) as api:
            result = api.client().payments.create(quote_id="q1.x.y", source="G", idempotency_key="order-42")
        self.assertEqual(api.sleeps, [1.0])
        self.assertEqual([call.headers["idempotency-key"] for call in api.calls], ["order-42", "order-42"])
        self.assertTrue(result.last_response.replayed)

    def test_a_retry_after_over_30_s_is_raised_at_once(self) -> None:
        reply = json_reply(429, envelope("RATE_LIMITED", {"retryAfterSec": 120}), {"retry-after": "120"})
        with MockApi(lambda call, i: reply) as api:
            with self.assertRaises(PappusError) as caught:
                api.client().faucet.request(account="C")
        self.assertEqual(caught.exception.code, "RATE_LIMITED")
        self.assertEqual(caught.exception.status, 429)
        self.assertEqual(caught.exception.details, {"retryAfterSec": 120})
        self.assertEqual(len(api.calls), 1)
        self.assertEqual(api.sleeps, [])

    def test_gives_up_after_max_retries(self) -> None:
        with MockApi(lambda call, i: json_reply(503, envelope("RELAYER_UNAVAILABLE"))) as api:
            with self.assertRaises(PappusError) as caught:
                api.client(max_retries=2).faucet.request(account="C")
            self.assertEqual(len(api.calls), 3)
            with self.assertRaises(PappusError):
                api.client().faucet.request(account="C", max_retries=0)
            self.assertEqual(len(api.calls), 4, "a per-call max_retries overrides the client's")
        error = caught.exception
        self.assertEqual((error.code, error.status, error.request_id), ("RELAYER_UNAVAILABLE", 503, "req_envelope"))

    def test_4xx_is_not_retried(self) -> None:
        with MockApi(lambda call, i: json_reply(400, envelope("INVALID_AMOUNT"))) as api:
            with self.assertRaises(PappusError) as caught:
                quote(api.client())
        self.assertEqual(caught.exception.code, "INVALID_AMOUNT")
        self.assertEqual(len(api.calls), 1)
        self.assertEqual(api.sleeps, [])

    def test_retries_a_dropped_connection(self) -> None:
        with MockApi(lambda call, i: Drop() if i == 0 else json_reply(200, {"ok": True})) as api:
            result = api.client().pairs.list()
        self.assertEqual(result, {"ok": True})
        self.assertEqual(len(api.calls), 2)
        self.assertEqual(len(api.sleeps), 1)

    def test_network_error_when_nothing_listens(self) -> None:
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        sleeps: List[float] = []
        client = Pappus(base_url=f"http://127.0.0.1:{port}", max_retries=1)
        client._sleep = sleeps.append
        with self.assertRaises(PappusError) as caught:
            client.pairs.list()
        self.assertEqual(caught.exception.code, "NETWORK_ERROR")
        self.assertEqual(caught.exception.status, 0)
        self.assertIsNotNone(caught.exception.__cause__)
        self.assertEqual(len(sleeps), 1, "retried once")

    def test_timeout_is_retried_then_raised(self) -> None:
        with MockApi(lambda call, i: Slow(0.5, json_reply(200, {"ok": True}))) as api:
            with self.assertRaises(PappusError) as caught:
                api.client(timeout=0.05, max_retries=1).pulse.get()
        self.assertEqual(caught.exception.code, "REQUEST_TIMEOUT")
        self.assertEqual(caught.exception.status, 0)
        self.assertEqual(caught.exception.details, {"timeout": 0.05})
        self.assertEqual(len(api.calls), 2)


class ErrorMappingTest(unittest.TestCase):
    def test_envelope_becomes_pappus_error(self) -> None:
        body = {
            "error": {
                "code": "NO_SAFE_ROUTE",
                "message": "no route clears the floor",
                "details": {"maxSafe": {"amount": "60.0000000", "atLeast": False}},
                "requestId": "req_original",
                "docs": "https://pappus.dev/docs#no-safe-route",
            }
        }
        with MockApi(lambda call, i: json_reply(422, body)) as api:
            with self.assertRaises(PappusError) as caught:
                quote(api.client())
        error = caught.exception
        self.assertEqual(error.code, "NO_SAFE_ROUTE")
        self.assertEqual(error.message, "no route clears the floor")
        self.assertEqual(error.status, 422)
        self.assertEqual(error.details, {"maxSafe": {"amount": "60.0000000", "atLeast": False}})
        self.assertEqual(error.request_id, "req_original", "the body's requestId wins (idempotent replays)")
        self.assertEqual(error.docs, "https://pappus.dev/docs#no-safe-route")
        self.assertEqual(str(error), "NO_SAFE_ROUTE: no route clears the floor")

    def test_falls_back_to_the_header_request_id_and_default_docs(self) -> None:
        body = {"error": {"code": "NOT_FOUND"}}
        with MockApi(lambda call, i: json_reply(404, body)) as api:
            with self.assertRaises(PappusError) as caught:
                api.client().request("GET", "/v1/nope")
        error = caught.exception
        self.assertEqual((error.code, error.message, error.status), ("NOT_FOUND", "NOT_FOUND", 404))
        self.assertEqual(error.request_id, "req_fake404")
        self.assertEqual(error.docs, "https://pappus.dev/docs#ref-errors")
        self.assertIsNone(error.details)

    def test_responses_that_are_not_pappus_json(self) -> None:
        with MockApi(lambda call, i: text_reply(502, "<html>Bad gateway</html>")) as api:
            with self.assertRaises(PappusError) as caught:
                api.client(max_retries=0).proof.get()
        self.assertEqual((caught.exception.code, caught.exception.status), ("UNEXPECTED_RESPONSE", 502))
        self.assertEqual(caught.exception.details, {"body": "<html>Bad gateway</html>"})

        with MockApi(lambda call, i: text_reply(200, "not json")) as api:
            with self.assertRaises(PappusError) as caught:
                api.client().proof.get()
        self.assertEqual((caught.exception.code, caught.exception.status), ("UNEXPECTED_RESPONSE", 200))
        self.assertEqual(len(api.calls), 1, "a 2xx that is not JSON is not retried")

    def test_errors_pickle(self) -> None:
        error = PappusError("RATE_LIMITED", "slow down", 429, {"retryAfterSec": 2}, "req_1")
        copy = pickle.loads(pickle.dumps(error))
        self.assertEqual(
            (copy.code, copy.message, copy.status, copy.details, copy.request_id, copy.docs),
            (error.code, error.message, error.status, error.details, error.request_id, error.docs),
        )


class ResourcesTest(unittest.TestCase):
    def test_methods_map_to_endpoints_and_camel_case_bodies(self) -> None:
        with MockApi(OK) as api:
            client = api.client(network="mainnet")
            cases = [
                (lambda: client.payments.create(quote_id="q1", source="GA", destination="GB", fee_account="GF"),
                 "POST", "/v1/payments", {"quoteId": "q1", "source": "GA", "destination": "GB", "feeAccount": "GF"}),
                (lambda: client.payments.create(source="GA", from_="USDC", to="ARS", amount="5", fee_bps=20),
                 "POST", "/v1/payments", {"source": "GA", "from": "USDC", "to": "ARS", "amount": "5", "feeBps": 20, "network": "mainnet"}),
                (lambda: client.transactions.submit(xdr="AAAA"),
                 "POST", "/v1/transactions", {"network": "mainnet", "xdr": "AAAA"}),
                (lambda: client.accounts.create(owner_public_key="ab" * 4, network="testnet"),
                 "POST", "/v1/accounts", {"network": "testnet", "ownerPublicKey": "abababab"}),
                (lambda: client.accounts.calls.prepare("CABC", action={"type": "revoke_all"}),
                 "POST", "/v1/accounts/CABC/calls", {"network": "mainnet", "action": {"type": "revoke_all"}}),
                (lambda: client.accounts.calls.submit("CABC", auth_entry="e", valid_until_ledger=9, signature={"type": "owner", "signature": "ff"}),
                 "POST", "/v1/accounts/CABC/calls/submit",
                 {"network": "mainnet", "authEntry": "e", "validUntilLedger": 9, "signature": {"type": "owner", "signature": "ff"}}),
                (lambda: client.deposits.cctp.prepare(source_chain="base-sepolia", amount="10.5", recipient="GA", max_fee="0"),
                 "POST", "/v1/deposits/cctp", {"sourceChain": "base-sepolia", "amount": "10.5", "recipient": "GA", "maxFee": "0"}),
                (lambda: client.deposits.cctp.complete(source_chain="base-sepolia", tx_hash="0xabc"),
                 "POST", "/v1/deposits/cctp/complete", {"sourceChain": "base-sepolia", "txHash": "0xabc"}),
                (lambda: client.faucet.request(account="CABC"),
                 "POST", "/v1/faucet", {"network": "mainnet", "account": "CABC"}),
                (lambda: client.grants.create(account="CABC", agent_key="aa", label="bot", limits={"USDC": {"perPeriod": "50"}}, expires_in_days=3),
                 "POST", "/v1/grants",
                 {"network": "mainnet", "account": "CABC", "agentKey": "aa", "label": "bot", "limits": {"USDC": {"perPeriod": "50"}}, "expiresInDays": 3}),
                (lambda: client.simulations.set_market(corridor="ar", scenario="thin"),
                 "POST", "/v1/simulations/market", {"corridor": "ar", "scenario": "thin"}),
                (lambda: client.simulations.run_remittance(corridor="ar", amount="25"),
                 "POST", "/v1/simulations/remittance", {"corridor": "ar", "amount": "25"}),
                (lambda: client.payment_links.create(label="Plan", amount="25", currency="USDC", destination="GM", return_url="https://x.example"),
                 "POST", "/v1/payment_links", {"label": "Plan", "amount": "25", "currency": "USDC", "destination": "GM", "returnUrl": "https://x.example"}),
                (lambda: client.payment_links.update("pl_1", active=False),
                 "POST", "/v1/payment_links/pl_1", {"active": False}),
                (lambda: client.payment_links.pay("pl_1", source="GP", from_="EURC"),
                 "POST", "/v1/payment_links/pl_1/payments", {"source": "GP", "from": "EURC"}),
                (lambda: client.cashouts.challenge(anchor="anclap", account="GA"),
                 "POST", "/v1/cashouts/challenge", {"network": "mainnet", "anchor": "anclap", "account": "GA"}),
                (lambda: client.cashouts.create(anchor="anclap", account="GA", asset="ARS", signed_challenge="AAAA", amount="25"),
                 "POST", "/v1/cashouts",
                 {"network": "mainnet", "anchor": "anclap", "account": "GA", "asset": "ARS", "signedChallenge": "AAAA", "amount": "25"}),
                (lambda: client.cashouts.transaction("co_1", from_="USDC"),
                 "POST", "/v1/cashouts/co_1/transaction", {"from": "USDC"}),
                (lambda: client.cashouts.transaction("co_1"),
                 "POST", "/v1/cashouts/co_1/transaction", {}),
                (lambda: client.request("post", "/v1/anything", {"a": 1}),
                 "POST", "/v1/anything", {"a": 1}),
            ]
            for call, method, path, body in cases:
                call()
                sent = api.calls[-1]
                self.assertEqual((sent.method, sent.path), (method, path))
                self.assertEqual(sent.json(), body, path)

            gets = [
                (lambda: client.transactions.retrieve("ab" * 32), f"/v1/transactions/{'ab' * 32}", {"network": ["mainnet"]}),
                (lambda: client.corridors.list(tolerance_bps=75), "/v1/corridors", {"network": ["mainnet"], "toleranceBps": ["75"]}),
                (lambda: client.pairs.list(network="testnet"), "/v1/pairs", {"network": ["testnet"]}),
                (lambda: client.pulse.get(), "/v1/pulse", {}),
                (lambda: client.proof.get(), "/v1/proof", {}),
                (lambda: client.accounts.retrieve("CABC"), "/v1/accounts/CABC", {"network": ["mainnet"]}),
                (lambda: client.accounts.agents.retrieve("CABC", "ff"), "/v1/accounts/CABC/agents/ff", {"network": ["mainnet"]}),
                (lambda: client.grants.retrieve("grt_1"), "/v1/grants/grt_1", {}),
                (lambda: client.simulations.get(), "/v1/simulations", {}),
                (lambda: client.anchors.list(), "/v1/anchors", {"network": ["mainnet"]}),
                (lambda: client.payment_links.retrieve("pl_1"), "/v1/payment_links/pl_1", {}),
                (lambda: client.payment_links.list(limit=3), "/v1/payment_links", {"limit": ["3"]}),
                (lambda: client.cashouts.retrieve("co_1"), "/v1/cashouts/co_1", {}),
                (lambda: client.cashouts.list(limit=5, starting_after="co_0"), "/v1/cashouts", {"limit": ["5"], "starting_after": ["co_0"]}),
                (lambda: client.request("GET", "/v1/x?a=1", query={"b": True, "c": None}), "/v1/x", {"a": ["1"], "b": ["true"]}),
            ]
            for call, path, query in gets:
                call()
                sent = api.calls[-1]
                self.assertEqual((sent.method, sent.path, sent.query), ("GET", path, query))
                self.assertEqual(sent.body, b"")

    def test_path_segments_are_encoded_and_checked(self) -> None:
        with MockApi(OK) as api:
            api.client().accounts.agents.retrieve("C/1", "a b")
            self.assertEqual(api.calls[0].path, "/v1/accounts/C%2F1/agents/a%20b")
            for bad in ("", None):
                with self.assertRaises(PappusError) as caught:
                    api.client().transactions.retrieve(bad)  # type: ignore[arg-type]
                self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")
        self.assertEqual(len(api.calls), 1)

    def test_amounts_are_checked_before_sending(self) -> None:
        with MockApi(OK) as api:
            client = api.client()
            for bad in (100.5, 100, "1e5", "-1", "0", "1.12345678"):
                with self.assertRaises(PappusError) as caught:
                    client.quotes.create(from_="USDC", to="EURC", amount=bad)  # type: ignore[arg-type]
                self.assertEqual((caught.exception.code, caught.exception.status), ("INVALID_AMOUNT", 0), repr(bad))
            with self.assertRaises(PappusError):
                client.deposits.cctp.prepare(source_chain="base-sepolia", amount="1.1234567", recipient="GA")
            from decimal import Decimal

            client.quotes.create(from_="USDC", to="EURC", amount=Decimal("1E+2"))
        self.assertEqual(len(api.calls), 1, "only the valid amount was sent")
        self.assertEqual(api.calls[0].json()["amount"], "100")

    def test_wait_polls_until_the_transaction_is_in_a_ledger(self) -> None:
        def responder(call, i):
            return json_reply(404, envelope("NOT_FOUND")) if i == 0 else json_reply(200, {"hash": "h", "successful": True})

        with MockApi(responder) as api:
            transaction = api.client().transactions.wait("h", network="mainnet")
        self.assertEqual(transaction["hash"], "h")
        self.assertEqual(api.sleeps, [2.0])
        self.assertEqual([call.param("network") for call in api.calls], ["mainnet", "mainnet"])

        with MockApi(lambda call, i: json_reply(404, envelope("NOT_FOUND"))) as api:
            with self.assertRaises(PappusError) as caught:
                api.client().transactions.wait("h", timeout=0)
        self.assertEqual(caught.exception.code, "WAIT_TIMEOUT")
        self.assertEqual(caught.exception.details, {"hash": "h", "network": "testnet"})


class OptionsTest(unittest.TestCase):
    def test_validates_options(self) -> None:
        cases: List[Tuple[Dict[str, Any], str]] = [
            ({"network": "devnet"}, "INVALID_NETWORK"),
            ({"max_retries": -1}, "INVALID_ARGUMENT"),
            ({"max_retries": True}, "INVALID_ARGUMENT"),
            ({"timeout": 0}, "INVALID_ARGUMENT"),
            ({"base_url": "pappus.dev"}, "INVALID_ARGUMENT"),
            ({"api_key": 42}, "INVALID_ARGUMENT"),
        ]
        for options, code in cases:
            with self.assertRaises(PappusError, msg=str(options)) as caught:
                Pappus(**options)
            self.assertEqual(caught.exception.code, code, options)

    def test_validates_per_call_options_before_sending(self) -> None:
        client = Pappus(base_url="http://127.0.0.1:9")  # nothing is sent
        for options in ({"timeout": 0}, {"timeout": -1.0}, {"max_retries": -1}):
            with self.assertRaises(PappusError, msg=str(options)) as caught:
                client.pulse.get(**options)  # type: ignore[arg-type]
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")

    def test_defaults(self) -> None:
        client = Pappus()
        self.assertEqual(
            (client.network, client.base_url, client.timeout, client.max_retries),
            ("testnet", "https://pappus.dev", 20.0, 2),
        )


if __name__ == "__main__":
    unittest.main()
