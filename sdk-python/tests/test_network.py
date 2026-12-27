"""The default network follows the API key's mode: live keys mainnet, test keys testnet."""

import unittest

from support import MockApi, json_reply

from pappus import Pappus, PappusError


class NetworkFromKeyTest(unittest.TestCase):
    def test_key_prefix_picks_the_network_when_none_is_given(self) -> None:
        cases = [
            ("sk_live_abc", "mainnet"),
            ("pk_live_abc", "mainnet"),
            ("sk_test_abc", "testnet"),
            ("pk_test_abc", "testnet"),
            ("some_other_key", "testnet"),
            (None, "testnet"),
            ("", "testnet"),
        ]
        for key, network in cases:
            self.assertEqual(Pappus(key).network, network, key)

    def test_a_matching_explicit_network_is_accepted(self) -> None:
        self.assertEqual(Pappus("sk_live_abc", network="mainnet").network, "mainnet")
        self.assertEqual(Pappus("pk_test_abc", network="testnet").network, "testnet")
        self.assertEqual(Pappus("unknown_abc", network="mainnet").network, "mainnet")
        self.assertEqual(Pappus(network="mainnet").network, "mainnet")

    def test_a_network_that_contradicts_the_key_raises(self) -> None:
        for key, network in (("sk_live_abc", "testnet"), ("pk_live_abc", "testnet"), ("sk_test_abc", "mainnet"), ("pk_test_abc", "mainnet")):
            with self.assertRaises(PappusError, msg=key) as caught:
                Pappus(key, network=network)  # type: ignore[arg-type]
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")
            self.assertEqual(caught.exception.status, 0)
            self.assertNotIn("abc", caught.exception.message, "the key is not echoed")

    def test_calls_use_the_key_network_by_default(self) -> None:
        with MockApi(lambda call, i: json_reply(200, {"ok": True})) as api:
            client = api.client(api_key="sk_live_abc")
            client.quotes.create(from_="USDC", to="EURC", amount="1")
            client.pairs.list()
            client.pairs.list(network="testnet")
        self.assertEqual(api.calls[0].json()["network"], "mainnet")
        self.assertEqual(api.calls[1].param("network"), "mainnet")
        self.assertEqual(api.calls[2].param("network"), "testnet", "a per-call network still overrides")


if __name__ == "__main__":
    unittest.main()
