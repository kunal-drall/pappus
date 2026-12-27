"""to_units and from_units, with the same rules as the API and the JS SDK."""

import unittest
from decimal import Decimal

import support  # noqa: F401  (puts src/ on sys.path)

from pappus import PappusError, from_units, to_units


class MoneyTest(unittest.TestCase):
    def test_round_trips_with_the_api_rules(self) -> None:
        self.assertEqual(to_units("100.50"), 1_005_000_000)
        self.assertEqual(to_units(" 1 "), 10_000_000)
        self.assertEqual(to_units("0.0000001"), 1)
        self.assertEqual(to_units("2.5", 6), 2_500_000)
        self.assertEqual(to_units("0", 7, allow_zero=True), 0)
        self.assertEqual(to_units(Decimal("100.50")), 1_005_000_000)
        self.assertEqual(to_units(Decimal("1E+2")), 1_000_000_000)
        self.assertEqual(from_units(1_005_000_000), "100.5000000")
        self.assertEqual(from_units(1), "0.0000001")
        self.assertEqual(from_units(-5), "-0.0000005")
        self.assertEqual(from_units(42, 0), "42")
        self.assertEqual(from_units(2_500_000, 6), "2.500000")
        for value in ("0.0000001", "1", "100.5", "92233720368547.7580700", "123456789012345678901234567890.1234567"):
            self.assertEqual(to_units(from_units(to_units(value))), to_units(value), value)
        for units in (1, 10_000_000, 123_456_789, 2**80):
            self.assertEqual(to_units(from_units(units)), units)

    def test_rejects_bad_input(self) -> None:
        def invalid(call, code="INVALID_AMOUNT"):
            with self.assertRaises(PappusError) as caught:
                call()
            self.assertEqual((caught.exception.code, caught.exception.status), (code, 0))

        for value in ("", " ", "0", "0.0000000", "-1", "+1", "1e5", ".5", "5.", "1,000", "1.12345678", "abc", "0x10", "١٢"):
            invalid(lambda: to_units(value))
        for wrong in (1, 1.5, True, None, b"1", Decimal("-1"), Decimal("NaN"), Decimal("Infinity")):
            invalid(lambda: to_units(wrong))  # type: ignore[arg-type]
        invalid(lambda: to_units("1.5", 0))
        for units in (1.0, True, "1", Decimal(1)):
            invalid(lambda: from_units(units))  # type: ignore[arg-type]
        invalid(lambda: to_units("1", -1), "INVALID_ARGUMENT")
        invalid(lambda: to_units("1", 256), "INVALID_ARGUMENT")
        invalid(lambda: from_units(1, 1.5), "INVALID_ARGUMENT")  # type: ignore[arg-type]


if __name__ == "__main__":
    unittest.main()
