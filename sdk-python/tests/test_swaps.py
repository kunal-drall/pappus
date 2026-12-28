"""Swaps: each method calls its route with the API's field names."""

import re
import unittest
from decimal import Decimal

from support import MockApi, json_reply

from pappus import PappusError

UUID4 = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
OK = lambda call, index: json_reply(200, {"ok": True})  # noqa: E731


class SwapsTest(unittest.TestCase):
    def test_each_method_calls_its_route(self) -> None:
        with MockApi(OK) as api:
            client = api.client()
            client.swaps.markets()
            client.swaps.quote(sell="USDC", buy="ARS", amount="10", venue="best")
            client.swaps.create(
                account="GACCOUNT", sell="ARS", buy="USDC", amount=Decimal("16250.5"), to="GSUPPLIER", venue="fx_pool", max_slippage_percent=1
            )
        self.assertEqual(
            [(c.method, c.path) for c in api.calls],
            [("GET", "/v1/swaps/markets"), ("POST", "/v1/swaps/quote"), ("POST", "/v1/swaps")],
        )
        markets, quote, create = api.calls
        self.assertEqual(markets.param("network"), "testnet")
        self.assertEqual(quote.json(), {"network": "testnet", "sell": "USDC", "buy": "ARS", "amount": "10", "venue": "best"})
        self.assertEqual(
            create.json(),
            {
                "network": "testnet",
                "account": "GACCOUNT",
                "sell": "ARS",
                "buy": "USDC",
                "amount": "16250.5",
                "to": "GSUPPLIER",
                "venue": "fx_pool",
                "maxSlippagePercent": "1",
            },
        )
        for call in (quote, create):
            self.assertRegex(call.headers["idempotency-key"], UUID4)

    def test_a_float_amount_is_refused_before_any_request(self) -> None:
        with MockApi(OK) as api:
            client = api.client()
            with self.assertRaises(PappusError) as caught:
                client.swaps.quote(sell="USDC", buy="ARS", amount=10.1)  # type: ignore[arg-type]
            self.assertEqual(caught.exception.code, "INVALID_AMOUNT")
        self.assertEqual(api.calls, [])

    def test_an_exact_buy_sends_buy_amount_and_one_side_only(self) -> None:
        with MockApi(OK) as api:
            client = api.client()
            client.swaps.create(account="GACCOUNT", sell="BRL", buy="ARS", buy_amount="50000", to="GSUPPLIER")
            for both in ({"amount": "1", "buy_amount": "1"}, {}):
                with self.assertRaises(PappusError) as caught:
                    client.swaps.quote(sell="USDC", buy="ARS", **both)  # type: ignore[arg-type]
                self.assertEqual(caught.exception.code, "INVALID_AMOUNT")
        self.assertEqual(len(api.calls), 1)
        self.assertEqual(
            api.calls[0].json(),
            {"network": "testnet", "account": "GACCOUNT", "sell": "BRL", "buy": "ARS", "buyAmount": "50000", "to": "GSUPPLIER"},
        )

    def test_a_trustline_refusal_carries_the_transaction_to_sign(self) -> None:
        refusal = {
            "error": {
                "code": "TRUSTLINE_REQUIRED",
                "message": "GACCOU… can't hold ARS yet",
                "details": {"asset": "ARS", "issuer": "GISSUER", "xdr": "AAAA", "networkPassphrase": "Test SDF Network ; September 2015"},
            }
        }
        with MockApi(lambda call, index: json_reply(409, refusal)) as api:
            with self.assertRaises(PappusError) as caught:
                api.client().swaps.create(account="GACCOUNT", sell="USDC", buy="ARS", amount="10")
        self.assertEqual(caught.exception.code, "TRUSTLINE_REQUIRED")
        self.assertEqual(caught.exception.details["xdr"], "AAAA")


if __name__ == "__main__":
    unittest.main()
