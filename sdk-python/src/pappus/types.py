"""Types shared across the SDK."""

from dataclasses import dataclass
from typing import Any, Callable, Dict, Iterable, List, Literal, Mapping, Optional, TypedDict

Network = Literal["testnet", "mainnet"]

#: Signs a transaction: ``(xdr, network_passphrase) -> signed xdr``, all base64 XDR strings.
Signer = Callable[[str, str], str]


@dataclass(frozen=True)
class ResponseInfo:
    """Metadata of the HTTP response a result came from."""

    status: int
    #: The ``x-request-id`` of this response.
    request_id: Optional[str]
    #: The ``Idempotency-Key`` sent (POST), or None.
    idempotency_key: Optional[str]
    #: True when the server replayed an earlier response for the same Idempotency-Key.
    replayed: bool


class PappusObject(Dict[str, Any]):
    """A JSON object from the API: a plain ``dict`` with the API's camelCase keys,
    plus ``last_response``, which is not part of the data (it doesn't show up in
    equality, iteration or ``json.dumps``)."""

    last_response: ResponseInfo

    def __init__(self, data: Mapping[str, Any], last_response: ResponseInfo) -> None:
        super().__init__(data)
        self.last_response = last_response


class PappusList(List[Any]):
    """A JSON array from the API, with ``last_response`` like ``PappusObject``."""

    last_response: ResponseInfo

    def __init__(self, data: Iterable[Any], last_response: ResponseInfo) -> None:
        super().__init__(data)
        self.last_response = last_response


class PayResult(TypedDict):
    """What ``Pappus.pay()`` returns."""

    #: The hash of the transaction in the ledger.
    hash: str
    explorer: str
    quote: PappusObject
    payment: PappusObject
    #: None when submitting failed ambiguously and the transaction was then found on the ledger.
    submission: Optional[PappusObject]
    transaction: PappusObject


EventType = Literal[
    "payment.succeeded",
    "payment.failed",
    "payment.expired",
    "account.created",
    "agent.added",
    "agent.removed",
    "agent.revoked_all",
    "account.swaps_set",
    "swap.succeeded",
    "agent.refused",
    "account.owner_rotated",
    "transfer.succeeded",
    "grant.approved",
    "grant.expired",
    "deposit.completed",
    "cashout.awaiting_payment",
    "cashout.completed",
    "cashout.failed",
    "ping",
]


class WebhookEvent(TypedDict):
    """A webhook event, as ``webhooks.verify()`` returns it."""

    #: ``evt_...``
    id: str
    #: One of ``EventType``; new types may be added, so ignore ones you don't handle.
    type: str
    #: ISO 8601 time the event happened.
    created: str
    #: ``"test"`` or ``"live"``.
    mode: str
    #: e.g. ``"2026-12-01"``.
    apiVersion: str
    data: Dict[str, Any]
