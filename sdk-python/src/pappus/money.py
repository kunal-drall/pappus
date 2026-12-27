"""Money: decimal strings <-> integer subunits, with the same rules as the API.

Amounts are decimal strings at the API edge, such as ``"100.50"``. Do arithmetic on
the integers ``to_units`` returns, never on floats.
"""

import re
from decimal import Decimal
from typing import Union

from .errors import PappusError

#: Stellar assets use 7 decimals (1 unit = 1 stroop).
STELLAR_DECIMALS = 7

#: An amount the SDK accepts: a decimal string, or a ``decimal.Decimal``.
AmountLike = Union[str, Decimal]

_AMOUNT = re.compile(r"[0-9]+(?:\.[0-9]+)?")


def _check_decimals(decimals: object) -> int:
    if not isinstance(decimals, int) or isinstance(decimals, bool) or not 0 <= decimals <= 255:
        raise PappusError("INVALID_ARGUMENT", "decimals must be an integer from 0 to 255")
    return decimals


def amount_string(value: object, field: str = "amount") -> str:
    """The decimal string to send for ``value``: a ``str`` as is, a ``Decimal`` in
    fixed-point notation. Floats, ints and anything else raise ``INVALID_AMOUNT``."""
    if isinstance(value, str):
        return value
    if isinstance(value, Decimal):
        return format(value, "f")
    raise PappusError(
        "INVALID_AMOUNT",
        f'{field} must be a decimal string such as "100.50" (or a decimal.Decimal), not {type(value).__name__}',
    )


def _parse(value: object, decimals: int, allow_zero: bool, field: str) -> int:
    _check_decimals(decimals)
    text = amount_string(value, field).strip()
    if not _AMOUNT.fullmatch(text):
        raise PappusError("INVALID_AMOUNT", f'{field} must be a positive decimal string, e.g. "100.50"')
    whole, _, fraction = text.partition(".")
    if len(fraction) > decimals:
        raise PappusError("INVALID_AMOUNT", f"{field} has more than {decimals} decimal places")
    scale: int = 10**decimals
    try:
        units = int(whole) * scale + int(fraction.ljust(decimals, "0") or "0")
    except ValueError:  # more digits than int() will parse
        raise PappusError("INVALID_AMOUNT", f"{field} has too many digits") from None
    if units <= 0 and not allow_zero:
        raise PappusError("INVALID_AMOUNT", f"{field} must be greater than zero")
    return units


def to_units(value: AmountLike, decimals: int = STELLAR_DECIMALS, allow_zero: bool = False) -> int:
    """Convert a decimal string to integer subunits: ``to_units("100.50") == 1005000000``.

    Rejects floats, ints, signs, exponents, more decimal places than ``decimals``, and
    zero (unless ``allow_zero``), raising ``PappusError`` with code ``INVALID_AMOUNT``.
    A ``decimal.Decimal`` is read in fixed-point notation.
    """
    return _parse(value, decimals, allow_zero, "amount")


def from_units(units: int, decimals: int = STELLAR_DECIMALS) -> str:
    """Convert integer subunits to a fixed-precision decimal string:
    ``from_units(1005000000) == "100.5000000"``."""
    if not isinstance(units, int) or isinstance(units, bool):
        raise PappusError("INVALID_AMOUNT", "units must be an int")
    _check_decimals(decimals)
    sign = "-" if units < 0 else ""
    scale: int = 10**decimals
    whole, fraction = divmod(abs(units), scale)
    return f"{sign}{whole}.{fraction:0{decimals}d}" if decimals > 0 else f"{sign}{whole}"


def checked_amount(value: object, field: str = "amount", decimals: int = STELLAR_DECIMALS, allow_zero: bool = False) -> str:
    """Validate an amount before it is sent and return the string to send."""
    text = amount_string(value, field)
    _parse(text, decimals, allow_zero, field)
    return text
