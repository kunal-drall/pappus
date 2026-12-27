"""Test helpers: puts src/ on sys.path and runs a local mock of the Pappus API.

The mock is an http.server on 127.0.0.1 with a random port, in a thread. A test
gives it a responder, ``(call, index) -> reply``, and reads back what the SDK sent.
"""

import json
import os
import sys
import threading
import time
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple, Union
from urllib.parse import parse_qs, urlsplit

SRC = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src")
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from pappus import Pappus  # noqa: E402

Reply = Tuple[int, bytes, Dict[str, str]]


@dataclass
class Call:
    method: str
    path: str
    query: Dict[str, List[str]]
    headers: Dict[str, str]
    body: bytes

    def json(self) -> Any:
        return json.loads(self.body or b"{}")

    def param(self, name: str) -> Optional[str]:
        values = self.query.get(name)
        return values[0] if values else None


class Drop:
    """Close the connection without answering."""


@dataclass
class Slow:
    """Answer only after ``seconds``."""

    seconds: float
    reply: Reply


Responder = Callable[[Call, int], Union[Reply, Drop, Slow]]


def json_reply(status: int, body: Any, headers: Optional[Mapping[str, str]] = None) -> Reply:
    sent = {"content-type": "application/json", "x-request-id": f"req_fake{status}"}
    sent.update(headers or {})
    return status, json.dumps(body).encode("utf-8"), sent


def text_reply(status: int, text: str) -> Reply:
    return status, text.encode("utf-8"), {"content-type": "text/html"}


def envelope(code: str, details: Any = None, request_id: Optional[str] = "req_envelope") -> Dict[str, Any]:
    error: Dict[str, Any] = {
        "code": code,
        "message": code.lower(),
        "details": details,
        "docs": "https://pappus.dev/docs#ref-errors",
    }
    if request_id is not None:
        error["requestId"] = request_id
    return {"error": error}


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: "_Server"

    def do_GET(self) -> None:
        self._handle()

    def do_POST(self) -> None:
        self._handle()

    def _handle(self) -> None:
        length = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(length) if length else b""
        url = urlsplit(self.path)
        call = Call(
            method=self.command,
            path=url.path,
            query=parse_qs(url.query),
            headers={key.lower(): value for key, value in self.headers.items()},
            body=body,
        )
        api = self.server.api
        with api.lock:
            api.calls.append(call)
            index = len(api.calls) - 1
        reply = api.responder(call, index)
        if isinstance(reply, Drop):
            self.close_connection = True
            return
        if isinstance(reply, Slow):
            time.sleep(reply.seconds)
            reply = reply.reply
        status, payload, headers = reply
        try:
            self.send_response(status)
            for key, value in headers.items():
                self.send_header(key, value)
            self.send_header("content-length", str(len(payload)))
            self.send_header("connection", "close")
            self.end_headers()
            self.wfile.write(payload)
        except OSError:  # the client gave up (a timeout test)
            pass
        self.close_connection = True

    def log_message(self, format: str, *args: Any) -> None:
        pass


class _Server(ThreadingHTTPServer):
    daemon_threads = True
    api: "MockApi"

    def handle_error(self, request: Any, client_address: Any) -> None:
        pass


class MockApi:
    """A mock Pappus API. Use as a context manager."""

    def __init__(self, responder: Responder) -> None:
        self.responder = responder
        self.calls: List[Call] = []
        self.sleeps: List[float] = []
        self.lock = threading.Lock()
        self._server = _Server(("127.0.0.1", 0), _Handler)
        self._server.api = self
        self._thread = threading.Thread(target=self._server.serve_forever, args=(0.02,), daemon=True)

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self._server.server_port}"

    def client(self, **options: Any) -> Pappus:
        """A client for this mock whose waits are recorded instead of slept."""
        options.setdefault("base_url", self.url + "/")
        client = Pappus(**options)
        client._sleep = self.sleeps.append
        return client

    def posts(self) -> List[Call]:
        return [call for call in self.calls if call.method == "POST"]

    def __enter__(self) -> "MockApi":
        self._thread.start()
        return self

    def __exit__(self, *exc: Any) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)
