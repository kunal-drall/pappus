"""Verify webhook events from Pappus.

Pappus POSTs each event as JSON with a ``Pappus-Signature`` header::

    Pappus-Signature: t=<unix seconds>,v1=<hex>

where ``v1`` is ``HMAC-SHA256(key=secret, msg=f"{t}.{raw_body}")`` in hex, and the
secret is the endpoint's whole ``whsec_...`` string. While a secret is being rotated
the header carries one ``v1`` per secret; any match passes.

    from pappus import webhooks

    event = webhooks.verify(raw_body, request.headers["Pappus-Signature"], secret)

Pass the raw request body exactly as received, before any JSON parsing.
"""

import hashlib
import hmac
import json
import time
from typing import FrozenSet, List, Optional, Tuple, Union, cast

from .errors import PappusError, WebhookSignatureError
from .types import WebhookEvent

__all__ = ["SIGNATURE_HEADER", "DEFAULT_TOLERANCE", "EVENT_TYPES", "Webhooks", "sign", "verify"]

#: The header that carries the signature.
SIGNATURE_HEADER = "Pappus-Signature"

#: How far, in seconds, the signature's timestamp may be from now.
DEFAULT_TOLERANCE = 300

#: Event types Pappus sends today. More may be added; ignore types you don't handle.
EVENT_TYPES: FrozenSet[str] = frozenset(
    {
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
    }
)

Payload = Union[bytes, bytearray, memoryview, str]


def _body(payload: object) -> bytes:
    if isinstance(payload, str):
        return payload.encode("utf-8")
    if isinstance(payload, (bytes, bytearray, memoryview)):
        return bytes(payload)
    raise PappusError(
        "INVALID_ARGUMENT",
        "payload must be the raw request body (bytes or str), not parsed JSON",
    )


def _check_secret(secret: object) -> str:
    if not isinstance(secret, str) or not secret:
        raise PappusError("INVALID_ARGUMENT", "secret must be the endpoint's signing secret (whsec_...)")
    return secret


def _digest(secret: str, timestamp: int, body: bytes) -> str:
    message = f"{timestamp}.".encode("ascii") + body
    return hmac.new(secret.encode("utf-8"), message, hashlib.sha256).hexdigest()


def _is_digits(value: str) -> bool:
    return value.isascii() and value.isdigit()


def _parse_header(header: object) -> Tuple[int, List[str]]:
    if not isinstance(header, str) or not header.strip():
        raise WebhookSignatureError(f"no {SIGNATURE_HEADER} header")
    malformed = WebhookSignatureError(
        f"the {SIGNATURE_HEADER} header is malformed; expected t=<unix seconds>,v1=<hex>"
    )
    timestamp: Optional[int] = None
    signatures: List[str] = []
    for item in header.split(","):
        if not item.strip():
            continue
        key, sep, value = item.partition("=")
        key, value = key.strip(), value.strip()
        if not sep:
            raise malformed
        if key == "t":
            if timestamp is not None or not _is_digits(value):
                raise malformed
            timestamp = int(value)
        elif key == "v1":
            signatures.append(value)
        # Other schemes (v0, a future v2) are ignored.
    if timestamp is None or not signatures:
        raise malformed
    return timestamp, signatures


def verify(
    payload: Payload,
    signature_header: str,
    secret: str,
    tolerance: Optional[int] = DEFAULT_TOLERANCE,
) -> WebhookEvent:
    """Check a webhook's signature and return the parsed event.

    ``payload`` is the raw request body (bytes, or the same text as str).
    ``signature_header`` is the value of the ``Pappus-Signature`` header.
    ``secret`` is the endpoint's ``whsec_...`` signing secret.
    ``tolerance`` is how many seconds the signed timestamp may be from now, to
    refuse replays of old events; None skips that check.

    Raises ``WebhookSignatureError`` (code ``INVALID_WEBHOOK_SIGNATURE``) when the header is
    missing or malformed, no ``v1`` signature matches, or the timestamp is outside
    the tolerance. Raises ``PappusError`` with code ``INVALID_ARGUMENT`` when an
    argument has the wrong type or a correctly signed payload is not a JSON object.
    """
    body = _body(payload)
    key = _check_secret(secret)
    if tolerance is not None and (
        not isinstance(tolerance, (int, float)) or isinstance(tolerance, bool) or tolerance < 0
    ):
        raise PappusError("INVALID_ARGUMENT", "tolerance must be a non-negative number of seconds, or None")

    timestamp, signatures = _parse_header(signature_header)
    expected = _digest(key, timestamp, body).encode("ascii")
    matched = False
    for signature in signatures:
        # Compare every candidate, in constant time per comparison.
        if hmac.compare_digest(expected, signature.encode("utf-8", "replace")):
            matched = True
    if not matched:
        raise WebhookSignatureError(
            f"no signature in the {SIGNATURE_HEADER} header matches this payload; "
            "check the endpoint secret and that you pass the raw request body"
        )

    if tolerance is not None:
        skew = time.time() - timestamp
        if abs(skew) > tolerance:
            when = f"{int(skew)} s old" if skew > 0 else f"{int(-skew)} s in the future"
            raise WebhookSignatureError(
                f"the signature timestamp is {when}, outside the {tolerance} s tolerance",
                details={"timestamp": timestamp, "tolerance": tolerance},
            )

    try:
        event = json.loads(body)
    except ValueError:
        event = None
    if not isinstance(event, dict):
        raise PappusError("INVALID_ARGUMENT", "the payload is correctly signed but is not a JSON object")
    return cast(WebhookEvent, event)


def sign(payload: Payload, secret: str, timestamp: Optional[int] = None) -> str:
    """The ``Pappus-Signature`` header value Pappus would send for ``payload``.
    Use it to test your webhook endpoint. ``timestamp`` defaults to now."""
    body = _body(payload)
    key = _check_secret(secret)
    if timestamp is None:
        timestamp = int(time.time())
    elif not isinstance(timestamp, int) or isinstance(timestamp, bool) or timestamp < 0:
        raise PappusError("INVALID_ARGUMENT", "timestamp must be a non-negative int of unix seconds")
    return f"t={timestamp},v1={_digest(key, timestamp, body)}"


class Webhooks:
    """``Pappus(...).webhooks``: the same functions as the ``pappus.webhooks`` module,
    for code that has a client at hand. Neither needs an API key."""

    SIGNATURE_HEADER = SIGNATURE_HEADER
    EVENT_TYPES = EVENT_TYPES
    verify = staticmethod(verify)
    sign = staticmethod(sign)
