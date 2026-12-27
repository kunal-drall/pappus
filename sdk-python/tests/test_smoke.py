"""Opt-in, read-only calls against a running Pappus server.

    PAPPUS_SMOKE_URL=http://localhost:8787 python3 -m unittest discover -s tests

Skipped unless PAPPUS_SMOKE_URL is set. Nothing here spends funds.
"""

import os
import unittest

import support  # noqa: F401  (puts src/ on sys.path)

from pappus import Pappus, PappusError

URL = os.environ.get("PAPPUS_SMOKE_URL")


@unittest.skipUnless(URL, "set PAPPUS_SMOKE_URL to run read-only calls against a Pappus server")
class SmokeTest(unittest.TestCase):
    def setUp(self) -> None:
        self.client = Pappus(base_url=str(URL))

    def test_pairs_and_a_mainnet_quote(self) -> None:
        pairs = self.client.pairs.list(network="testnet")
        self.assertEqual(pairs["network"], "testnet")
        self.assertTrue(pairs["pairs"])

        quote = self.client.quotes.create(network="mainnet", from_="USDC", to="EURC", amount="100")
        self.assertEqual(quote["network"], "mainnet")
        self.assertIn(quote["verdict"], ("ok", "no_safe_route", "no_route", "no_reference"))
        self.assertRegex(quote.last_response.request_id or "", r"^req_")

    def test_api_errors_map_to_pappus_error(self) -> None:
        with self.assertRaises(PappusError) as caught:
            self.client.quotes.create(from_="USDC", to="USDC", amount="1")
        self.assertEqual((caught.exception.code, caught.exception.status), ("SAME_ASSET", 400))
        self.assertRegex(caught.exception.request_id or "", r"^req_")


if __name__ == "__main__":
    unittest.main()
