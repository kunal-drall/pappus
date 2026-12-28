"""API resources: one class per group of endpoints, reached as attributes of ``Pappus``.

Keyword arguments are snake_case and map to the API's camelCase fields. Nested
objects (an account action, grant limits, a call signature) are dicts sent as they
are, with the API's camelCase keys. Results are dicts with the API's keys.
"""

from decimal import Decimal
from typing import TYPE_CHECKING, Any, Dict, List, Mapping, Optional, Union, cast
from urllib.parse import quote

from .errors import PappusError
from .money import AmountLike, checked_amount
from .types import Network, PappusObject

if TYPE_CHECKING:  # pragma: no cover
    from .client import Pappus

__all__ = [
    "Accounts",
    "AccountAgents",
    "AccountCalls",
    "CctpDeposits",
    "Corridors",
    "Deposits",
    "Faucet",
    "Grants",
    "Hedges",
    "Pairs",
    "Payments",
    "Proof",
    "Pulse",
    "Quotes",
    "Simulations",
    "Status",
    "Transactions",
]

#: USDC on EVM chains (CCTP amounts) has 6 decimals.
_EVM_USDC_DECIMALS = 6


def _compact(body: Mapping[str, Any]) -> Dict[str, Any]:
    """Drop fields left as None, as JSON.stringify drops undefined."""
    return {key: value for key, value in body.items() if value is not None}


def _segment(value: object, name: str) -> str:
    """One URL path segment, percent-encoded like encodeURIComponent."""
    if not isinstance(value, str) or not value:
        raise PappusError("INVALID_ARGUMENT", f"{name} must be a non-empty string")
    return quote(value, safe="!*'()")


#: A percentage the API takes as a decimal string, such as "20" or "0.5".
PercentLike = Union[str, int, Decimal]


def _percent(value: PercentLike, name: str) -> str:
    """A percentage as the API's decimal string. Floats are refused: 0.1 + 0.2 is not 0.3."""
    if isinstance(value, bool) or not isinstance(value, (str, int, Decimal)):
        raise PappusError("INVALID_ARGUMENT", f"{name} must be a string, int or Decimal, such as \"20\" or \"0.5\"")
    return format(value, "f") if isinstance(value, Decimal) else str(value)


class _Resource:
    def __init__(self, client: "Pappus") -> None:
        self._client = client

    def _network(self, network: Optional[str]) -> str:
        return network if network is not None else self._client.network

    def _post(
        self,
        path: str,
        body: Mapping[str, Any],
        idempotency_key: Optional[str],
        timeout: Optional[float],
        max_retries: Optional[int],
        headers: Optional[Mapping[str, str]],
    ) -> PappusObject:
        result = self._client.request(
            "POST",
            path,
            body,
            idempotency_key=idempotency_key,
            timeout=timeout,
            max_retries=max_retries,
            headers=headers,
        )
        return cast(PappusObject, result)

    def _get(
        self,
        path: str,
        query: Optional[Mapping[str, Any]],
        timeout: Optional[float],
        max_retries: Optional[int],
        headers: Optional[Mapping[str, str]],
    ) -> PappusObject:
        result = self._client.request(
            "GET", path, query=query, timeout=timeout, max_retries=max_retries, headers=headers
        )
        return cast(PappusObject, result)


class Quotes(_Resource):
    def create(
        self,
        *,
        from_: str,
        to: str,
        amount: AmountLike,
        tolerance_bps: Optional[int] = None,
        fee_bps: Optional[int] = None,
        network: Optional[Network] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/quotes``: quote a conversion, scored against the oracle reference.

        A refusal is a quote with ``verdict`` other than ``"ok"``, not an error.
        ``from_`` is sent as ``from``. ``amount`` is the gross amount the sender pays.
        """
        body = {
            "network": self._network(network),
            "from": from_,
            "to": to,
            "amount": checked_amount(amount),
            "toleranceBps": tolerance_bps,
            "feeBps": fee_bps,
        }
        return self._post("/v1/quotes", _compact(body), idempotency_key, timeout, max_retries, headers)


class Payments(_Resource):
    def create(
        self,
        *,
        source: str,
        quote_id: Optional[str] = None,
        destination: Optional[str] = None,
        memo: Optional[str] = None,
        fee_account: Optional[str] = None,
        from_: Optional[str] = None,
        to: Optional[str] = None,
        amount: Optional[AmountLike] = None,
        tolerance_bps: Optional[int] = None,
        fee_bps: Optional[int] = None,
        network: Optional[Network] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/payments``: build an unsigned guarded payment.

        Pass ``quote_id`` to use the floor that quote locked (the network then comes
        from the quote), or ``from_``, ``to`` and ``amount`` to quote in the same call.
        """
        body = {
            "quoteId": quote_id,
            "source": source,
            "destination": destination,
            "memo": memo,
            "feeAccount": fee_account,
            "from": from_,
            "to": to,
            "amount": checked_amount(amount) if amount is not None else None,
            "toleranceBps": tolerance_bps,
            "feeBps": fee_bps,
            "network": network if quote_id is not None else self._network(network),
        }
        return self._post("/v1/payments", _compact(body), idempotency_key, timeout, max_retries, headers)


class Transactions(_Resource):
    def submit(
        self,
        *,
        xdr: str,
        network: Optional[Network] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/transactions``: submit a signed transaction (base64 XDR)."""
        body = {"network": self._network(network), "xdr": xdr}
        return self._post("/v1/transactions", body, idempotency_key, timeout, max_retries, headers)

    def retrieve(
        self,
        hash: str,
        *,
        network: Optional[Network] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/transactions/:hash``. Raises ``NOT_FOUND`` (404) until the
        transaction is in a ledger."""
        path = f"/v1/transactions/{_segment(hash, 'hash')}"
        return self._get(path, {"network": self._network(network)}, timeout, max_retries, headers)

    def wait(
        self,
        hash: str,
        *,
        network: Optional[Network] = None,
        timeout: float = 60.0,
        interval: float = 2.0,
    ) -> PappusObject:
        """Poll until the transaction is in a ledger (successful or not) and return it.

        ``timeout`` is how long to keep polling, in seconds, and ``interval`` the time
        between polls. Raises ``WAIT_TIMEOUT`` when the time is up.
        """
        return self._client._wait(hash, network=network, timeout=timeout, interval=interval)


class Pairs(_Resource):
    def list(
        self,
        *,
        network: Optional[Network] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/pairs``: supported stablecoins and the price feeds behind each pair."""
        return self._get("/v1/pairs", {"network": self._network(network)}, timeout, max_retries, headers)


class Corridors(_Resource):
    def list(
        self,
        *,
        network: Optional[Network] = None,
        tolerance_bps: Optional[int] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/corridors``: local-currency corridors. Mainnet only today; the
        testnet list is empty."""
        query = {"network": self._network(network), "toleranceBps": tolerance_bps}
        return self._get("/v1/corridors", query, timeout, max_retries, headers)


class Pulse(_Resource):
    def get(
        self,
        *,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/pulse``: live mainnet probes of each corridor."""
        return self._get("/v1/pulse", None, timeout, max_retries, headers)


class Proof(_Resource):
    def get(
        self,
        *,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/proof``: the deployed contracts and the recorded demo."""
        return self._get("/v1/proof", None, timeout, max_retries, headers)


class AccountAgents(_Resource):
    def retrieve(
        self,
        address: str,
        key: str,
        *,
        network: Optional[Network] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/accounts/:address/agents/:key``: an agent's terms and spending."""
        path = f"/v1/accounts/{_segment(address, 'address')}/agents/{_segment(key, 'key')}"
        return self._get(path, {"network": self._network(network)}, timeout, max_retries, headers)


class AccountCalls(_Resource):
    def prepare(
        self,
        address: str,
        *,
        action: Mapping[str, Any],
        network: Optional[Network] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/accounts/:address/calls``: the payload to sign for ``action``,
        e.g. ``{"type": "transfer", "token": "USDC", "to": "G...", "amount": "5"}``."""
        path = f"/v1/accounts/{_segment(address, 'address')}/calls"
        body = {"network": self._network(network), "action": action}
        return self._post(path, body, idempotency_key, timeout, max_retries, headers)

    def submit(
        self,
        address: str,
        *,
        auth_entry: str,
        valid_until_ledger: int,
        signature: Mapping[str, Any],
        network: Optional[Network] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/accounts/:address/calls/submit``: submit a prepared call with its
        signature, ``{"type": "owner", "signature": ...}`` or
        ``{"type": "agent", "publicKey": ..., "signature": ...}``."""
        path = f"/v1/accounts/{_segment(address, 'address')}/calls/submit"
        body = {
            "network": self._network(network),
            "authEntry": auth_entry,
            "validUntilLedger": valid_until_ledger,
            "signature": signature,
        }
        return self._post(path, body, idempotency_key, timeout, max_retries, headers)


class Accounts(_Resource):
    agents: AccountAgents
    calls: AccountCalls

    def __init__(self, client: "Pappus") -> None:
        super().__init__(client)
        self.agents = AccountAgents(client)
        self.calls = AccountCalls(client)

    def create(
        self,
        *,
        owner_public_key: str,
        network: Optional[Network] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/accounts``: deploy a Pappus account for an ML-DSA-44 owner key (hex)."""
        body = {"network": self._network(network), "ownerPublicKey": owner_public_key}
        return self._post("/v1/accounts", body, idempotency_key, timeout, max_retries, headers)

    def retrieve(
        self,
        address: str,
        *,
        network: Optional[Network] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/accounts/:address``: an account's balances."""
        path = f"/v1/accounts/{_segment(address, 'address')}"
        return self._get(path, {"network": self._network(network)}, timeout, max_retries, headers)


class CctpDeposits(_Resource):
    def prepare(
        self,
        *,
        source_chain: str,
        amount: AmountLike,
        recipient: str,
        max_fee: Optional[AmountLike] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/deposits/cctp``: the EVM calls that send USDC to a Stellar
        account with Circle CCTP. ``amount`` and ``max_fee`` have up to 6 decimals."""
        body = {
            "sourceChain": source_chain,
            "amount": checked_amount(amount, "amount", _EVM_USDC_DECIMALS),
            "recipient": recipient,
            "maxFee": checked_amount(max_fee, "max_fee", _EVM_USDC_DECIMALS, allow_zero=True)
            if max_fee is not None
            else None,
        }
        return self._post("/v1/deposits/cctp", _compact(body), idempotency_key, timeout, max_retries, headers)

    def complete(
        self,
        *,
        source_chain: str,
        tx_hash: str,
        submitter: Optional[str] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/deposits/cctp/complete``: finish a deposit from its burn
        transaction hash (0x...)."""
        body = {"sourceChain": source_chain, "txHash": tx_hash, "submitter": submitter}
        return self._post("/v1/deposits/cctp/complete", _compact(body), idempotency_key, timeout, max_retries, headers)


class Deposits(_Resource):
    cctp: CctpDeposits

    def __init__(self, client: "Pappus") -> None:
        super().__init__(client)
        self.cctp = CctpDeposits(client)


class Faucet(_Resource):
    def request(
        self,
        *,
        account: str,
        network: Optional[Network] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/faucet``: test money for a wallet (G...) or a Pappus account (C...).

        A wallet that can't hold the coins yet gets ``TRUSTLINE_REQUIRED`` with
        ``details["xdr"]`` to sign and submit before asking again.
        """
        body = {"network": self._network(network), "account": account}
        return self._post("/v1/faucet", body, idempotency_key, timeout, max_retries, headers)


class Grants(_Resource):
    def create(
        self,
        *,
        account: str,
        agent_key: str,
        label: str,
        limits: Mapping[str, Any],
        period_hours: Optional[int] = None,
        recipients: Optional[List[str]] = None,
        expires_in_days: Optional[int] = None,
        return_url: Optional[str] = None,
        network: Optional[Network] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/grants``: a link the account owner opens to approve an agent key.

        ``limits`` is per token code, e.g. ``{"USDC": {"perPeriod": "50", "perTx": "10"}}``
        or ``{"USDC": "50"}``.
        """
        body = {
            "network": self._network(network),
            "account": account,
            "agentKey": agent_key,
            "label": label,
            "limits": limits,
            "periodHours": period_hours,
            "recipients": recipients,
            "expiresInDays": expires_in_days,
            "returnUrl": return_url,
        }
        return self._post("/v1/grants", _compact(body), idempotency_key, timeout, max_retries, headers)

    def retrieve(
        self,
        id: str,
        *,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/grants/:id``: pending, approved, changed, revoked or expired."""
        return self._get(f"/v1/grants/{_segment(id, 'id')}", None, timeout, max_retries, headers)


class PaymentLinks(_Resource):
    """A fixed price and a hosted checkout page at ``url``; the price is each payment's floor."""

    def create(
        self,
        *,
        label: str,
        amount: AmountLike,
        currency: str,
        destination: str,
        description: Optional[str] = None,
        memo: Optional[str] = None,
        return_url: Optional[str] = None,
        network: Optional[Network] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/payment_links``: needs a secret key. ``destination`` must hold a trustline for ``currency``."""
        body = {
            "label": label,
            "amount": checked_amount(amount),
            "currency": currency,
            "destination": destination,
            "description": description,
            "memo": memo,
            "returnUrl": return_url,
            "network": network,
        }
        return self._post("/v1/payment_links", _compact(body), idempotency_key, timeout, max_retries, headers)

    def list(
        self,
        *,
        limit: Optional[int] = None,
        starting_after: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/payment_links``: this key's mode, newest first. Needs a secret key."""
        return self._get("/v1/payment_links", _compact({"limit": limit, "starting_after": starting_after}), timeout, max_retries, headers)

    def retrieve(
        self,
        id: str,
        *,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/payment_links/:id``: the full link for its workspace's keys, the checkout view for anyone else."""
        return self._get(f"/v1/payment_links/{_segment(id, 'id')}", None, timeout, max_retries, headers)

    def update(
        self,
        id: str,
        *,
        active: Optional[bool] = None,
        label: Optional[str] = None,
        description: Optional[str] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/payment_links/:id``: switch a link off or on, or rename it. Needs a secret key."""
        body = _compact({"active": active, "label": label, "description": description})
        return self._post(f"/v1/payment_links/{_segment(id, 'id')}", body, idempotency_key, timeout, max_retries, headers)

    def pay(
        self,
        id: str,
        *,
        source: str,
        from_: Optional[str] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/payment_links/:id/payments``: unsigned XDR paying the price. ``from_`` is sent as ``from``."""
        body = _compact({"source": source, "from": from_})
        return self._post(f"/v1/payment_links/{_segment(id, 'id')}/payments", body, idempotency_key, timeout, max_retries, headers)


class Anchors(_Resource):
    def list(
        self,
        *,
        network: Optional[Network] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/anchors``: anchors that pay out to bank accounts, with the coins and limits each takes now."""
        return self._get("/v1/anchors", {"network": self._network(network)}, timeout, max_retries, headers)


class Cashouts(_Resource):
    """Stablecoins to a bank account through a Stellar anchor (SEP-10, SEP-24).

    The wallet signs twice: the anchor's sign-in challenge, which can't move money,
    then the payment. The anchor collects identity and bank details on its own page.
    """

    def challenge(
        self,
        *,
        anchor: str,
        account: str,
        network: Optional[Network] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/cashouts/challenge``: the anchor's SEP-10 challenge for the account to sign."""
        body = {"network": self._network(network), "anchor": anchor, "account": account}
        return self._post("/v1/cashouts/challenge", body, idempotency_key, timeout, max_retries, headers)

    def create(
        self,
        *,
        anchor: str,
        account: str,
        asset: str,
        signed_challenge: str,
        amount: Optional[AmountLike] = None,
        lang: Optional[str] = None,
        network: Optional[Network] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/cashouts``: start a withdrawal. Open the returned ``url`` (shown once) for identity and bank details."""
        body = {
            "network": self._network(network),
            "anchor": anchor,
            "account": account,
            "asset": asset,
            "signedChallenge": signed_challenge,
            "amount": checked_amount(amount) if amount is not None else None,
            "lang": lang,
        }
        return self._post("/v1/cashouts", _compact(body), idempotency_key, timeout, max_retries, headers)

    def retrieve(
        self,
        id: str,
        *,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/cashouts/:id``: where it stands; ``payment`` says what to send once ``awaiting_payment``."""
        return self._get(f"/v1/cashouts/{_segment(id, 'id')}", None, timeout, max_retries, headers)

    def list(
        self,
        *,
        limit: Optional[int] = None,
        starting_after: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/cashouts``: cash-outs started with this key's mode, newest first. Needs a secret key."""
        query = _compact({"limit": limit, "starting_after": starting_after})
        return self._get("/v1/cashouts", query, timeout, max_retries, headers)

    def transaction(
        self,
        id: str,
        *,
        from_: Optional[str] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/cashouts/:id/transaction``: unsigned XDR paying the anchor, with its memo.

        With ``from_`` (sent as ``from``), a guarded conversion into the payout coin comes first.
        Raises ``CASHOUT_NOT_READY`` (409) until the anchor is waiting for the payment.
        """
        body = _compact({"from": from_})
        return self._post(f"/v1/cashouts/{_segment(id, 'id')}/transaction", body, idempotency_key, timeout, max_retries, headers)


class Simulations(_Resource):
    def get(
        self,
        *,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/simulations``: the testnet simulator's corridors and markets."""
        return self._get("/v1/simulations", None, timeout, max_retries, headers)

    def set_market(
        self,
        *,
        corridor: str,
        scenario: str,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/simulations/market``: set a simulated corridor's market to
        ``"healthy"``, ``"thin"`` or ``"manipulated"``."""
        body = {"corridor": corridor, "scenario": scenario}
        return self._post("/v1/simulations/market", body, idempotency_key, timeout, max_retries, headers)

    def run_remittance(
        self,
        *,
        corridor: str,
        amount: AmountLike,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/simulations/remittance``: send a simulated remittance (USDC, at most 500)."""
        body = {"corridor": corridor, "amount": checked_amount(amount)}
        return self._post("/v1/simulations/remittance", body, idempotency_key, timeout, max_retries, headers)


class Hedges(_Resource):
    """Rate locks: cash-settled FX forwards against the US dollar, on testnet only.

    A business that will pay (``side="buy_usd"``) or be paid (``"sell_usd"``) in US
    dollars later locks a rate today. Both sides put up ``cap_percent`` of the amount
    as margin, and settlement at the oracle's fixing moves at most that much either way.
    ``create`` and ``settle`` return unsigned XDR for the business's wallet to sign
    and submit with ``transactions.submit``. On mainnet these raise ``TESTNET_ONLY``.
    """

    def markets(
        self,
        *,
        network: Optional[Network] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/hedges/markets``: currencies, spot and forward rates, pool liquidity and limits."""
        return self._get("/v1/hedges/markets", {"network": self._network(network)}, timeout, max_retries, headers)

    def _terms(
        self, currency: str, side: str, amount: AmountLike, tenor: str, cap_percent: PercentLike, network: Optional[str]
    ) -> Dict[str, Any]:
        return {
            "network": self._network(network),
            "currency": currency,
            "side": side,
            "amount": checked_amount(amount),
            "tenor": tenor,
            "capPercent": _percent(cap_percent, "cap_percent"),
        }

    def quote(
        self,
        *,
        currency: str,
        side: str,
        amount: AmountLike,
        tenor: str,
        cap_percent: PercentLike,
        network: Optional[Network] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/hedges/quote``: the rate the contract would lock, the margin and what settles if the rate moves.

        ``amount`` is in US dollars; ``tenor`` is like ``"15m"``, ``"12h"`` or ``"30d"``.
        """
        body = self._terms(currency, side, amount, tenor, cap_percent, network)
        return self._post("/v1/hedges/quote", body, idempotency_key, timeout, max_retries, headers)

    def create(
        self,
        *,
        account: str,
        currency: str,
        side: str,
        amount: AmountLike,
        tenor: str,
        cap_percent: PercentLike,
        max_slippage_percent: Optional[PercentLike] = None,
        network: Optional[Network] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/hedges``: unsigned XDR opening the rate lock, for ``account`` to sign.

        ``max_slippage_percent`` (0 to 3, default 0.5) is how far the rate may move
        between this call and the signature; the contract refuses a worse rate.
        """
        body = self._terms(currency, side, amount, tenor, cap_percent, network)
        body["account"] = account
        if max_slippage_percent is not None:
            body["maxSlippagePercent"] = _percent(max_slippage_percent, "max_slippage_percent")
        return self._post("/v1/hedges", body, idempotency_key, timeout, max_retries, headers)

    def list(
        self,
        *,
        account: str,
        network: Optional[Network] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/hedges``: the account's rate locks, newest first, marked at today's rate."""
        query = {"network": self._network(network), "account": account}
        return self._get("/v1/hedges", query, timeout, max_retries, headers)

    def retrieve(
        self,
        id: str,
        *,
        network: Optional[Network] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/hedges/:id``: one rate lock (``hg_…``): open, matured, settled or voided."""
        return self._get(f"/v1/hedges/{_segment(id, 'id')}", {"network": self._network(network)}, timeout, max_retries, headers)

    def settle(
        self,
        id: str,
        *,
        account: str,
        network: Optional[Network] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/hedges/:id/settle``: unsigned XDR settling a matured rate lock at the oracle's fixing.

        Anyone may settle; ``account`` signs and pays the fee. Raises ``HEDGE_NOT_MATURED``
        or ``HEDGE_CLOSED`` (409).
        """
        body = {"network": self._network(network), "account": account}
        return self._post(f"/v1/hedges/{_segment(id, 'id')}/settle", body, idempotency_key, timeout, max_retries, headers)

    def claim(
        self,
        *,
        account: str,
        network: Optional[Network] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/hedges/claim``: unsigned XDR sending a payout the contract held for ``account``.

        A settlement holds the payout when the owner can't receive it (say, it had no USDC
        trustline). Raises ``NOTHING_TO_CLAIM`` (409) when nothing is held.
        """
        body = {"network": self._network(network), "account": account}
        return self._post("/v1/hedges/claim", body, idempotency_key, timeout, max_retries, headers)


class Swaps(_Resource):
    """Swaps at the oracle's rate through the FX Pool contracts, on testnet only.

    A pool swaps USDC and one local coin at Reflector's FX rate plus a fixed spread.
    It stops on a stale or jumping price and caps net dollars in and out per five
    minutes and per day; two currencies swap through the FX Router. The Stellar order
    book fills instead when it gives more, never below the pools' price. ``create``
    returns unsigned XDR for the trader's wallet to sign and submit with
    ``transactions.submit``, for itself or for ``to``. On mainnet these raise ``TESTNET_ONLY``.
    """

    def markets(
        self,
        *,
        network: Optional[Network] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/swaps/markets``: each pool's oracle rate, spread, reserves, remaining limits and breaker state."""
        return self._get("/v1/swaps/markets", {"network": self._network(network)}, timeout, max_retries, headers)

    def quote(
        self,
        *,
        sell: str,
        buy: str,
        amount: Optional[AmountLike] = None,
        buy_amount: Optional[AmountLike] = None,
        venue: Optional[str] = None,
        network: Optional[Network] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/swaps/quote``: the best fill for ``amount`` of ``sell`` right now.

        ``sell`` and ``buy`` are any two of ``"USDC"`` and the pools' currencies. Give
        ``buy_amount`` instead of ``amount`` to buy exactly that much of ``buy`` (an
        invoice): the reply's ``sell`` is what it costs.
        ``venue`` is ``"best"`` (the default), ``"fx_pool"`` or ``"stellar_dex"``; the
        reply's ``venue`` says which fills and ``compared`` what each gives. Raises
        ``INSUFFICIENT_LIQUIDITY`` or ``TRADING_LIMIT`` (409), ``BREAKER_OPEN`` or
        ``PRICE_STALE`` (503).
        """
        body: Dict[str, Any] = {"network": self._network(network), "sell": sell, "buy": buy, **_swap_amount(amount, buy_amount)}
        if venue is not None:
            body["venue"] = venue
        return self._post("/v1/swaps/quote", body, idempotency_key, timeout, max_retries, headers)

    def create(
        self,
        *,
        account: str,
        sell: str,
        buy: str,
        amount: Optional[AmountLike] = None,
        buy_amount: Optional[AmountLike] = None,
        to: Optional[str] = None,
        venue: Optional[str] = None,
        max_slippage_percent: Optional[PercentLike] = None,
        network: Optional[Network] = None,
        idempotency_key: Optional[str] = None,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``POST /v1/swaps``: unsigned XDR for the swap, for ``account`` to sign.

        ``to`` pays what's bought to another account, such as a supplier paid in its
        own currency; it needs a trustline for it (``DESTINATION_NO_TRUSTLINE`` otherwise).
        With ``buy_amount`` it delivers exactly that much and spends at most the reply's
        ``maxSent``, never more than the pools charge.
        ``max_slippage_percent`` (0 to 3, default 0.5) is how much less than quoted the
        swap may give; the transaction refuses less, and on the order book never accepts
        less than the pools' price. An account that can't hold what it buys gets
        ``TRUSTLINE_REQUIRED`` (409) whose ``details["xdr"]`` is an unsigned trustline to
        sign and submit first.
        """
        body: Dict[str, Any] = {
            "network": self._network(network),
            "account": account,
            "sell": sell,
            "buy": buy,
            **_swap_amount(amount, buy_amount),
        }
        if to is not None:
            body["to"] = to
        if venue is not None:
            body["venue"] = venue
        if max_slippage_percent is not None:
            body["maxSlippagePercent"] = _percent(max_slippage_percent, "max_slippage_percent")
        return self._post("/v1/swaps", body, idempotency_key, timeout, max_retries, headers)


def _swap_amount(amount: Optional[AmountLike], buy_amount: Optional[AmountLike]) -> Dict[str, str]:
    """A swap fixes one side: the amount sold, or exactly the amount bought."""
    if (amount is None) == (buy_amount is None):
        raise PappusError("INVALID_AMOUNT", "give amount (what you sell) or buy_amount (exactly what's bought), not both")
    return {"amount": checked_amount(amount)} if amount is not None else {"buyAmount": checked_amount(buy_amount, "buy_amount")}


class Status(_Resource):
    def get(
        self,
        *,
        timeout: Optional[float] = None,
        max_retries: Optional[int] = None,
        headers: Optional[Mapping[str, str]] = None,
    ) -> PappusObject:
        """``GET /v1/status``: Pappus and the Stellar services it depends on, checked live."""
        return self._get("/v1/status", None, timeout, max_retries, headers)
