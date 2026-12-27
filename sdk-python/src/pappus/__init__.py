"""Pappus SDK for Python: stablecoin payments on Stellar behind an oracle price guard.

    from pappus import Pappus

    pappus = Pappus(network="testnet")
    quote = pappus.quotes.create(from_="USDC", to="EURC", amount="100.00")

Money is a decimal string at the API edge. Use ``to_units`` and ``from_units`` to do
arithmetic on ints, never on floats. Standard library only.
"""

from . import webhooks
from ._version import VERSION
from .client import Pappus
from .errors import PappusError, WebhookSignatureError
from .money import STELLAR_DECIMALS, AmountLike, from_units, to_units
from .types import EventType, Network, PappusList, PappusObject, PayResult, ResponseInfo, Signer, WebhookEvent

__version__ = VERSION

__all__ = [
    "VERSION",
    "STELLAR_DECIMALS",
    "AmountLike",
    "EventType",
    "Network",
    "Pappus",
    "PappusError",
    "PappusList",
    "PappusObject",
    "PayResult",
    "ResponseInfo",
    "Signer",
    "WebhookEvent",
    "WebhookSignatureError",
    "from_units",
    "to_units",
    "webhooks",
]
