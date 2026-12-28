"""Rate locks and the status page: each method calls its route with the API's field names."""

import re
import unittest
from decimal import Decimal

from support import MockApi, json_reply

from pappus import PappusError

UUID4 = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
OK = lambda call, index: json_reply(200, {"ok": True})  # noqa: E731
TERMS = {"currency": "ARS", "side": "buy_usd", "amount": "100", "tenor": "30d"}


class HedgesTest(unittest.TestCase):
    def test_each_method_calls_its_route(self) -> None:
        with MockApi(OK) as api:
            client = api.client()
            client.hedges.markets()
            client.hedges.quote(cap_percent="20", **TERMS)
            client.hedges.create(account="GACCOUNT", cap_percent=20, max_slippage_percent=Decimal("0.5"), **TERMS)
            client.hedges.list(account="GACCOUNT")
            client.hedges.retrieve("hg_7")
            client.hedges.settle("hg_7", account="GACCOUNT")
            client.hedges.claim(account="GACCOUNT")
            client.status.get()
        seen = [(c.method, c.path) for c in api.calls]
        self.assertEqual(
            seen,
            [
                ("GET", "/v1/hedges/markets"),
                ("POST", "/v1/hedges/quote"),
                ("POST", "/v1/hedges"),
                ("GET", "/v1/hedges"),
                ("GET", "/v1/hedges/hg_7"),
                ("POST", "/v1/hedges/hg_7/settle"),
                ("POST", "/v1/hedges/claim"),
                ("GET", "/v1/status"),
            ],
        )
        markets, quote, create, listed, retrieved, settle, claim, status = api.calls
        self.assertEqual(markets.param("network"), "testnet")
        self.assertEqual(quote.json(), {**TERMS, "capPercent": "20", "network": "testnet"})
        self.assertEqual(
            create.json(),
            {**TERMS, "capPercent": "20", "account": "GACCOUNT", "maxSlippagePercent": "0.5", "network": "testnet"},
        )
        self.assertEqual((listed.param("account"), listed.param("network")), ("GACCOUNT", "testnet"))
        self.assertEqual(retrieved.param("network"), "testnet")
        self.assertEqual(settle.json(), {"account": "GACCOUNT", "network": "testnet"})
        self.assertEqual(claim.json(), {"account": "GACCOUNT", "network": "testnet"})
        for call in (quote, create, settle, claim):
            self.assertRegex(call.headers["idempotency-key"], UUID4)
        self.assertNotIn("idempotency-key", status.headers)

    def test_floats_and_bad_ids_are_refused_before_any_request(self) -> None:
        with MockApi(OK) as api:
            client = api.client()
            with self.assertRaises(PappusError) as caught:
                client.hedges.quote(cap_percent=12.5, **TERMS)  # type: ignore[arg-type]
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")
            with self.assertRaises(PappusError) as caught:
                client.hedges.retrieve("")
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")
        self.assertEqual(api.calls, [])


if __name__ == "__main__":
    unittest.main()
