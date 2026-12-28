"""The Pappus API client."""

import email.utils
import http.client
import json
import math
import random
import socket
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from decimal import Decimal
from email.message import Message
from typing import Any, Callable, Dict, Mapping, Optional, Tuple, cast
from urllib.parse import urlencode

from ._version import VERSION
from .errors import PappusError
from .money import AmountLike
from .resources import (
    Accounts,
    Anchors,
    Cashouts,
    PaymentLinks,
    Corridors,
    Deposits,
    Faucet,
    Grants,
    Hedges,
    Pairs,
    Payments,
    Proof,
    Pulse,
    Quotes,
    Simulations,
    Status,
    Swaps,
    Transactions,
)
from .types import Network, PappusList, PappusObject, PayResult, ResponseInfo, Signer
from .webhooks import Webhooks

__all__ = ["Pappus"]

DEFAULT_BASE_URL = "https://pappus.dev"
USER_AGENT = f"pappus-python/{VERSION}"
#: Same header the JavaScript SDK sends (as pappus-sdk-js/<version>).
CLIENT_HEADER = f"pappus-sdk-python/{VERSION}"
NETWORKS = ("testnet", "mainnet")

#: Key prefixes and the network each key mode works on.
_KEY_NETWORKS = (
    ("sk_live_", "live", "mainnet"),
    ("pk_live_", "live", "mainnet"),
    ("sk_test_", "test", "testnet"),
    ("pk_test_", "test", "testnet"),
)

#: The SDK never waits longer than this between retries; a longer Retry-After is raised to the caller.
MAX_RETRY_WAIT = 30.0
BACKOFF_BASE = 0.5
BACKOFF_MAX = 8.0
DEFAULT_WAIT_TIMEOUT = 60.0
DEFAULT_WAIT_INTERVAL = 2.0
#: After a transaction's time bound has passed it can no longer land; pay() stops looking a little later.
EXPIRY_GRACE = 15.0

_MISSING: Any = object()


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _new_idempotency_key() -> str:
    return str(uuid.uuid4())


def _backoff(attempt: int) -> float:
    """Full-jitter exponential backoff: attempt 0 -> 0.25-0.5 s, 1 -> 0.5-1 s, ... capped at 8 s."""
    factor: int = 2**attempt
    ceiling = min(BACKOFF_MAX, BACKOFF_BASE * factor)
    return ceiling / 2 + random.random() * (ceiling / 2)


def _retry_after(header: Optional[str], details: Any) -> Optional[float]:
    """How long the server asked us to wait, in seconds: the Retry-After header
    (seconds or an HTTP date), else details.retryAfterSec from the error body."""
    if header and header.strip():
        text = header.strip()
        try:
            seconds = float(text)
        except ValueError:
            seconds = None
        if seconds is not None and math.isfinite(seconds):
            return max(0.0, seconds)
        try:
            when = email.utils.parsedate_to_datetime(text)
        except (TypeError, ValueError, IndexError, OverflowError):
            when = None
        if when is not None:
            if when.tzinfo is None:
                when = when.replace(tzinfo=timezone.utc)
            return max(0.0, when.timestamp() - time.time())
    from_body = details.get("retryAfterSec") if isinstance(details, dict) else None
    if isinstance(from_body, (int, float)) and not isinstance(from_body, bool) and math.isfinite(from_body):
        return max(0.0, float(from_body))
    return None


def _parse_json(text: str) -> Any:
    try:
        return json.loads(text)
    except ValueError:
        return _MISSING


def _json_default(value: Any) -> Any:
    if isinstance(value, Decimal):
        return format(value, "f")
    raise TypeError(f"{type(value).__name__} is not JSON serialisable")


def _query_value(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


def _build_url(base_url: str, path: str, query: Optional[Mapping[str, Any]]) -> str:
    url = base_url + (path if path.startswith("/") else f"/{path}")
    params = [(key, _query_value(value)) for key, value in (query or {}).items() if value is not None]
    if params:
        url += ("&" if "?" in url else "?") + urlencode(params)
    return url


def _lower_keys(headers: Optional[Mapping[str, str]]) -> Dict[str, str]:
    return {str(key).lower(): str(value) for key, value in (headers or {}).items()}


def _message_of(error: BaseException) -> str:
    return str(error) or type(error).__name__


def _error_from_response(status: int, request_id: Optional[str], data: Any, text: str) -> PappusError:
    """The API's error envelope as a PappusError."""
    envelope = data.get("error") if isinstance(data, dict) else None
    if isinstance(envelope, dict) and isinstance(envelope.get("code"), str):
        code = envelope["code"]
        message = envelope.get("message")
        body_id = envelope.get("requestId")
        docs = envelope.get("docs")
        return PappusError(
            code,
            message if isinstance(message, str) else code,
            status,
            envelope.get("details"),
            # On an idempotent replay the body names the original request; prefer it.
            body_id if isinstance(body_id, str) else request_id,
            docs if isinstance(docs, str) else None,
        )
    return PappusError(
        "UNEXPECTED_RESPONSE",
        f"HTTP {status} without a Pappus error body",
        status,
        {"body": text[:500]},
        request_id,
    )


def _with_response(data: Any, info: ResponseInfo) -> Any:
    if isinstance(data, dict):
        return PappusObject(data, info)
    if isinstance(data, list):
        return PappusList(data, info)
    return data


def _timestamp(value: Any) -> Optional[float]:
    """Unix seconds of an ISO 8601 time from the API, or None."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if text[-1:] in ("Z", "z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp()


def _outcome_unknown(error: BaseException) -> bool:
    """True when a failed submit may still have reached the network, so the transaction
    could land: no response, a server error, or a refusal without result codes
    (Horizon timed out rather than rejecting)."""
    if not isinstance(error, PappusError):
        return False
    if error.status == 0 or error.status >= 500:
        return True
    details = error.details if isinstance(error.details, dict) else {}
    return error.code == "TRANSACTION_FAILED" and details.get("resultCodes") is None


def _sign(signer: Signer, xdr: str, network_passphrase: str) -> str:
    try:
        signed = signer(xdr, network_passphrase)
    except PappusError:
        raise
    except Exception as error:
        raise PappusError("SIGNER_ERROR", f"the signer did not sign: {_message_of(error)}") from error
    if isinstance(signed, str) and signed:
        return signed
    raise PappusError("SIGNER_ERROR", "the signer must return the signed transaction as a base64 XDR string")


def _check_timeout(value: object) -> float:
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) or value <= 0:
        raise PappusError("INVALID_ARGUMENT", "timeout must be a positive number of seconds")
    return float(value)


def _check_retries(value: object) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        raise PappusError("INVALID_ARGUMENT", "max_retries must be a non-negative integer")
    return value


def _key_network(api_key: str) -> Optional[Tuple[str, str]]:
    for prefix, mode, network in _KEY_NETWORKS:
        if api_key.startswith(prefix):
            return mode, network
    return None


# ---------------------------------------------------------------------------
# Client
# ---------------------------------------------------------------------------


class Pappus:
    """A Pappus API client.

    ``network`` is the default for calls that take one; a per-call ``network``
    overrides it. When it is None the network follows the API key: mainnet for
    ``sk_live_``/``pk_live_`` keys, testnet otherwise. Passing a network that
    contradicts the key's mode raises ``INVALID_ARGUMENT``.

    ``timeout`` is per attempt, in seconds. ``max_retries`` is how many times a
    request is retried after network errors, timeouts, 5xx, 429 and
    ``IDEMPOTENCY_IN_PROGRESS``.
    """

    network: str
    base_url: str
    timeout: float
    max_retries: int

    quotes: Quotes
    payments: Payments
    transactions: Transactions
    pairs: Pairs
    corridors: Corridors
    pulse: Pulse
    proof: Proof
    accounts: Accounts
    deposits: Deposits
    faucet: Faucet
    grants: Grants
    hedges: Hedges
    swaps: Swaps
    status: Status
    simulations: Simulations
    webhooks: Webhooks

    def __init__(
        self,
        api_key: Optional[str] = None,
        network: Optional[Network] = None,
        base_url: str = DEFAULT_BASE_URL,
        timeout: float = 20.0,
        max_retries: int = 2,
        headers: Optional[Mapping[str, str]] = None,
    ) -> None:
        if api_key is not None and not isinstance(api_key, str):
            raise PappusError("INVALID_ARGUMENT", "api_key must be a string")
        if network is not None and network not in NETWORKS:
            raise PappusError("INVALID_NETWORK", 'network must be "testnet" or "mainnet"')
        key_mode = _key_network(api_key) if api_key else None
        if network is None:
            network = cast(Network, key_mode[1] if key_mode else "testnet")
        elif key_mode and network != key_mode[1]:
            mode, key_net = key_mode
            raise PappusError(
                "INVALID_ARGUMENT",
                f'a {mode} API key works on {key_net}, but network is "{network}"; '
                f"leave network out or use a {'test' if mode == 'live' else 'live'} key",
            )
        if not isinstance(base_url, str) or not base_url.startswith(("http://", "https://")):
            raise PappusError("INVALID_ARGUMENT", "base_url must be an http:// or https:// URL")
        if headers is not None and not isinstance(headers, Mapping):
            raise PappusError("INVALID_ARGUMENT", "headers must be a mapping of header names to values")

        self.network = network
        self.base_url = base_url.rstrip("/")
        self.timeout = _check_timeout(timeout)
        self.max_retries = _check_retries(max_retries)
        self._api_key = api_key or None
        self._headers = _lower_keys(headers)
        self._opener = urllib.request.build_opener()
        #: Replaced in tests to skip the waits between retries and polls.
        self._sleep: Callable[[float], None] = time.sleep

        self.quotes = Quotes(self)
        self.payments = Payments(self)
        self.transactions = Transactions(self)
        self.pairs = Pairs(self)
        self.corridors = Corridors(self)
        self.pulse = Pulse(self)
        self.proof = Proof(self)
        self.accounts = Accounts(self)
        self.deposits = Deposits(self)
        self.payment_links = PaymentLinks(self)
        self.anchors = Anchors(self)
        self.cashouts = Cashouts(self)
        self.faucet = Faucet(self)
        self.grants = Grants(self)
        self.hedges = Hedges(self)
        self.swaps = Swaps(self)
        self.status = Status(self)
        self.simulations = Simulations(self)
        self.webhooks = Webhooks()

    def __repr__(self) -> str:
        return f"Pappus(network={self.network!r}, base_url={self.base_url!r})"

    # -- Low level ------------------------------------------------------------

    def request(
        self,
        method: str,
        path: str,
        body: Any = None,
        *,
        query: Optional[Mapping[str, Any]] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> Any:
        """Call any endpoint with the SDK's headers, retries and error mapping.

        Every request other than GET carries an ``Idempotency-Key`` (yours or a random
        UUID) that is reused across its retries. JSON objects come back as
        ``PappusObject`` (a dict with ``last_response``).
        """
        verb = str(method).upper()
        write = verb != "GET"
        key = (idempotency_key if idempotency_key is not None else _new_idempotency_key()) if write else None

        sent = {"accept": "application/json", "user-agent": USER_AGENT, "x-pappus-client": CLIENT_HEADER}
        sent.update(self._headers)
        sent.update(_lower_keys(headers))
        if self._api_key:
            sent["authorization"] = f"Bearer {self._api_key}"
        payload: Optional[bytes] = None
        if write:
            sent["content-type"] = "application/json"
            sent["idempotency-key"] = cast(str, key)
            # Serialised once, so every retry sends the same bytes under the same key.
            try:
                payload = json.dumps(
                    body if body is not None else {},
                    ensure_ascii=False,
                    allow_nan=False,
                    separators=(",", ":"),
                    default=_json_default,
                ).encode("utf-8")
            except (TypeError, ValueError) as error:
                raise PappusError("INVALID_ARGUMENT", f"the request body is not JSON: {error}") from error

        url = _build_url(self.base_url, path, query)
        retries = self.max_retries if max_retries is None else _check_retries(max_retries)
        per_attempt = self.timeout if timeout is None else _check_timeout(timeout)

        attempt = 0
        while True:
            retryable = False
            wait: Optional[float] = None
            try:
                status, response_headers, raw = self._send(url, verb, sent, payload, per_attempt)
            except (socket.timeout, TimeoutError) as error:
                failure = self._timeout_error(verb, path, per_attempt, error)
                retryable = True
            except urllib.error.URLError as error:
                if isinstance(error.reason, (socket.timeout, TimeoutError)):
                    failure = self._timeout_error(verb, path, per_attempt, error)
                else:
                    failure = PappusError("NETWORK_ERROR", f"{verb} {path} failed: {error.reason}")
                    failure.__cause__ = error
                retryable = True
            except (OSError, http.client.HTTPException) as error:
                failure = PappusError("NETWORK_ERROR", f"{verb} {path} failed: {_message_of(error)}")
                failure.__cause__ = error
                retryable = True
            except ValueError as error:  # a URL or header urllib refuses to send
                raise PappusError("INVALID_ARGUMENT", f"{verb} {path}: {error}") from error
            else:
                text = raw.decode("utf-8", "replace")
                data = _parse_json(text)
                request_id = response_headers.get("x-request-id")
                if 200 <= status < 300:
                    if data is not _MISSING:
                        replayed = response_headers.get("idempotent-replayed") == "true"
                        return _with_response(data, ResponseInfo(status, request_id, key, replayed))
                    failure = PappusError(
                        "UNEXPECTED_RESPONSE",
                        f"HTTP {status} with a body that is not JSON",
                        status,
                        {"body": text[:500]},
                        request_id,
                    )
                else:
                    failure = _error_from_response(status, request_id, None if data is _MISSING else data, text)
                    retryable = (
                        status >= 500
                        or status == 429
                        or (status == 409 and failure.code == "IDEMPOTENCY_IN_PROGRESS")
                    )
                    wait = _retry_after(response_headers.get("retry-after"), failure.details)

            if not retryable or attempt >= retries:
                raise failure
            delay = wait if wait is not None else _backoff(attempt)
            # Asked to wait longer than we are willing to block: hand the error (with retryAfterSec) back.
            if delay > MAX_RETRY_WAIT:
                raise failure
            self._sleep(delay)
            attempt += 1

    def _send(
        self, url: str, method: str, headers: Dict[str, str], data: Optional[bytes], timeout: float
    ) -> Tuple[int, Message, bytes]:
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with self._opener.open(request, timeout=timeout) as response:
                return response.status, response.headers, response.read()
        except urllib.error.HTTPError as error:
            try:
                body = error.read() if error.fp is not None else b""
            finally:
                error.close()
            return error.code, error.headers, body

    @staticmethod
    def _timeout_error(verb: str, path: str, timeout: float, cause: BaseException) -> PappusError:
        failure = PappusError(
            "REQUEST_TIMEOUT",
            f"{verb} {path} got no response within {timeout:g} s",
            details={"timeout": timeout},
        )
        failure.__cause__ = cause
        return failure

    # -- Polling --------------------------------------------------------------

    def _wait(
        self,
        hash: str,
        *,
        network: Optional[str] = None,
        timeout: float = DEFAULT_WAIT_TIMEOUT,
        interval: float = DEFAULT_WAIT_INTERVAL,
    ) -> PappusObject:
        network = network if network is not None else self.network
        deadline = time.monotonic() + timeout
        while True:
            try:
                return self.transactions.retrieve(hash, network=cast(Network, network))
            except PappusError as error:
                if not (error.status == 404 and error.code == "NOT_FOUND"):
                    raise
            left = deadline - time.monotonic()
            if left <= 0:
                raise PappusError(
                    "WAIT_TIMEOUT",
                    f"transaction {hash} was not in a ledger on {network} after {timeout:g} s",
                    details={"hash": hash, "network": network},
                )
            self._sleep(min(interval, left))

    # -- pay() ----------------------------------------------------------------

    def pay(
        self,
        *,
        from_: str,
        to: str,
        amount: AmountLike,
        source: str,
        signer: Signer,
        destination: Optional[str] = None,
        tolerance_bps: Optional[int] = None,
        fee_bps: Optional[int] = None,
        fee_account: Optional[str] = None,
        memo: Optional[str] = None,
        network: Optional[Network] = None,
        wait_timeout: Optional[float] = None,
        idempotency_key: Optional[str] = None,
    ) -> PayResult:
        """Quote, build, sign, submit and confirm a guarded payment in one call:
        quote -> payment from the quote's id -> ``signer(xdr, network_passphrase)``
        -> submit -> wait until it is in a ledger.

        ``source`` is the G... account that pays and signs; ``destination`` defaults
        to it. ``signer`` returns the signed XDR. ``wait_timeout`` (seconds) defaults
        to shortly after the transaction's time bound.

        With ``idempotency_key``, each step uses a key derived from it
        (``<key>.quote``, ``<key>.payment``, ``<key>.submit``), so repeating ``pay()``
        with the same key within 24 hours replays the first quote, transaction and
        submission instead of paying twice.

        Raises ``PappusError`` with code ``NO_SAFE_ROUTE``, ``NO_ROUTE`` or
        ``NO_REFERENCE`` (details: ``verdict``, ``reason``, ``maxSafe``, ``quote``)
        when the quote is refused; nothing is signed then.
        """
        if not callable(signer):
            raise PappusError(
                "INVALID_ARGUMENT", "pay() needs a signer: a callable (xdr, network_passphrase) -> signed xdr"
            )
        if not isinstance(source, str) or not source:
            raise PappusError("INVALID_ARGUMENT", "pay() needs source, the G... account that pays and signs")

        def step(name: str) -> Optional[str]:
            return f"{idempotency_key}.{name}" if idempotency_key else None

        quote = self.quotes.create(
            network=network if network is not None else cast(Network, self.network),
            from_=from_,
            to=to,
            amount=amount,
            tolerance_bps=tolerance_bps,
            fee_bps=fee_bps,
            idempotency_key=step("quote"),
        )
        if quote.get("verdict") != "ok" or not quote.get("id"):
            verdict = str(quote.get("verdict") if quote.get("verdict") is not None else "no_route")
            reason = quote.get("reason")
            raise PappusError(
                verdict.upper(),
                reason if reason is not None else f"the quote was refused: {verdict}",
                422,
                {"verdict": verdict, "reason": reason, "maxSafe": quote.get("maxSafe"), "quote": quote},
                quote.last_response.request_id,
            )

        payment = self.payments.create(
            quote_id=quote["id"],
            source=source,
            destination=destination,
            memo=memo,
            fee_account=fee_account,
            idempotency_key=step("payment"),
        )
        signed_xdr = _sign(signer, payment["xdr"], payment["networkPassphrase"])

        submission: Optional[PappusObject] = None
        submit_error: Optional[PappusError] = None
        try:
            submission = self.transactions.submit(
                network=payment["network"], xdr=signed_xdr, idempotency_key=step("submit")
            )
        except PappusError as error:
            if not _outcome_unknown(error):
                raise
            # The transaction may still land; look for it by hash until its time bound has passed.
            submit_error = error

        # A wallet may change the transaction (and so its hash); the server reports the hash it submitted.
        submitted_hash = submission.get("hash") if submission is not None else None
        tx_hash: str = submitted_hash if submitted_hash is not None else payment["hash"]
        expires_at = _timestamp(payment.get("expiresAt"))
        if wait_timeout is None:
            if expires_at is None:
                wait_timeout = DEFAULT_WAIT_TIMEOUT
            else:
                wait_timeout = max(DEFAULT_WAIT_TIMEOUT / 2, expires_at + EXPIRY_GRACE - time.time())

        try:
            transaction = self.transactions.wait(tx_hash, network=payment["network"], timeout=wait_timeout)
        except PappusError as error:
            if submit_error is not None and error.code == "WAIT_TIMEOUT":
                # Past its time bound the network can no longer accept it, so it was not paid.
                expired = expires_at is not None and time.time() > expires_at
                raise PappusError(
                    "WAIT_TIMEOUT",
                    f"submitting {tx_hash} failed ({submit_error.message}) and it is not on {payment['network']}; "
                    + ("it has expired, so it was not paid" if expired else "its outcome is not known yet"),
                    details={
                        "hash": tx_hash,
                        "network": payment["network"],
                        "expired": expired,
                        "submitError": submit_error,
                    },
                ) from submit_error
            raise

        if not transaction.get("successful"):
            raise PappusError(
                "TRANSACTION_FAILED",
                "the transaction is in a ledger but failed",
                422,
                {"hash": tx_hash, "explorer": transaction.get("explorer"), "transaction": transaction},
                transaction.last_response.request_id,
            )
        return {
            "hash": tx_hash,
            "explorer": cast(str, transaction.get("explorer")),
            "quote": quote,
            "payment": payment,
            "submission": submission,
            "transaction": transaction,
        }
