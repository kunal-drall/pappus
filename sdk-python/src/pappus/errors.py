"""Errors raised by the Pappus SDK."""

from typing import Any, Optional, Tuple

ERRORS_DOCS = "https://pappus.dev/docs#ref-errors"


class PappusError(Exception):
    """Every failure the SDK reports.

    Errors from the API carry its stable ``code``, the HTTP ``status`` and the
    ``request_id`` to quote to support. Errors raised in the SDK itself (network
    failures, timeouts, a signer that refused, bad arguments) have ``status`` 0.
    """

    code: str
    message: str
    status: int
    details: Any
    request_id: Optional[str]
    docs: str

    def __init__(
        self,
        code: str,
        message: str,
        status: int = 0,
        details: Any = None,
        request_id: Optional[str] = None,
        docs: Optional[str] = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.details = details
        self.request_id = request_id
        self.docs = docs if docs is not None else ERRORS_DOCS

    def __str__(self) -> str:
        return f"{self.code}: {self.message}"

    def __repr__(self) -> str:
        return (
            f"{type(self).__name__}(code={self.code!r}, message={self.message!r}, "
            f"status={self.status!r}, request_id={self.request_id!r})"
        )

    def __reduce__(self) -> Tuple[Any, ...]:
        # Exception pickles from self.args, which holds only the message.
        return (PappusError, (self.code, self.message, self.status, self.details, self.request_id, self.docs))


class WebhookSignatureError(PappusError):
    """A webhook failed verification: a missing or malformed ``Pappus-Signature``
    header, no matching signature, or a timestamp outside the tolerance.
    Its code is always ``INVALID_WEBHOOK_SIGNATURE`` and its status 0."""

    def __init__(self, message: str, details: Any = None) -> None:
        super().__init__("INVALID_WEBHOOK_SIGNATURE", message, 0, details)

    def __reduce__(self) -> Tuple[Any, ...]:
        return (WebhookSignatureError, (self.message, self.details))
