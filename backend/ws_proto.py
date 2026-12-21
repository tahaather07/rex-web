"""Minimal, zero-dependency RFC 6455 WebSocket framing & handshake for asyncio streams."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import os
import struct
from typing import Optional, Protocol

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

OP_CONT = 0x0
OP_TEXT = 0x1
OP_BINARY = 0x2
OP_CLOSE = 0x8
OP_PING = 0x9
OP_PONG = 0xA


class AsyncByteStream(Protocol):
    async def read(self, n: int = 65536) -> bytes: ...
    async def readexactly(self, n: int) -> bytes: ...
    async def readuntil(self, separator: bytes = b"\n") -> bytes: ...
    def write(self, data: bytes) -> None: ...
    async def drain(self) -> None: ...
    async def close(self) -> None: ...


class WebSocketClosed(Exception):
    def __init__(self, code: int = 1000, reason: str = "") -> None:
        super().__init__(f"WebSocket closed ({code}): {reason}")
        self.code = code
        self.reason = reason


def _mask_bytes(data: bytes, mask: bytes) -> bytes:
    if not data:
        return b""
    n = len(data)
    # Fast C-level XOR via int.from_bytes for larger chunks, fallback for tiny chunks
    if n >= 64:
        full_mask = (mask * ((n // 4) + 1))[:n]
        a = int.from_bytes(data, "little")
        b = int.from_bytes(full_mask, "little")
        return (a ^ b).to_bytes(n, "little")
    out = bytearray(data)
    m0, m1, m2, m3 = mask[0], mask[1], mask[2], mask[3]
    for i in range(n):
        r = i & 3
        out[i] ^= m0 if r == 0 else (m1 if r == 1 else (m2 if r == 2 else m3))
    return bytes(out)


def encode_frame(opcode: int, payload: bytes, *, fin: bool = True, masked: bool = False) -> bytes:
    b0 = (0x80 if fin else 0x00) | (opcode & 0x0F)
    length = len(payload)
    mask_bit = 0x80 if masked else 0x00
    header = bytearray([b0])
    if length < 126:
        header.append(mask_bit | length)
    elif length < 65536:
        header.append(mask_bit | 126)
        header.extend(struct.pack("!H", length))
    else:
        header.append(mask_bit | 127)
        header.extend(struct.pack("!Q", length))
    if masked:
        mask = os.urandom(4)
        header.extend(mask)
        return bytes(header) + _mask_bytes(payload, mask)
    return bytes(header) + payload


class WebSocketConn:
    """Async RFC 6455 WebSocket connection over any AsyncByteStream."""

    def __init__(self, stream: AsyncByteStream, *, is_client: bool, subprotocol: str = "") -> None:
        self.stream = stream
        self.is_client = is_client
        self.subprotocol = subprotocol
        self._write_lock = asyncio.Lock()
        self._closed = False

    async def recv_frame(self, max_bytes: int = 16 * 1024 * 1024) -> tuple[bool, int, bytes]:
        """Read a single raw WebSocket frame: (fin, opcode, payload)."""
        try:
            hdr = await self.stream.readexactly(2)
        except (asyncio.IncompleteReadError, EOFError, ConnectionError, OSError) as exc:
            raise WebSocketClosed(1006, str(exc)) from exc

        b0, b1 = hdr[0], hdr[1]
        fin = bool(b0 & 0x80)
        opcode = b0 & 0x0F
        masked = bool(b1 & 0x80)
        length = b1 & 0x7F

        try:
            if length == 126:
                length = struct.unpack("!H", await self.stream.readexactly(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", await self.stream.readexactly(8))[0]
            if length > max_bytes:
                raise WebSocketClosed(1009, f"frame too large: {length}")
            mask = await self.stream.readexactly(4) if masked else b""
            payload = await self.stream.readexactly(length) if length else b""
        except (asyncio.IncompleteReadError, EOFError, ConnectionError, OSError) as exc:
            raise WebSocketClosed(1006, str(exc)) from exc

        if masked:
            payload = _mask_bytes(payload, mask)
        return fin, opcode, payload

    async def recv_message(self, max_bytes: int = 16 * 1024 * 1024) -> tuple[int, bytes]:
        """Read a complete (possibly fragmented) WebSocket message, handling pings transparently."""
        msg_opcode: Optional[int] = None
        chunks: list[bytes] = []
        total = 0

        while True:
            fin, opcode, payload = await self.recv_frame(max_bytes=max_bytes)
            if opcode == OP_PING:
                await self.send_frame(OP_PONG, payload)
                continue
            if opcode == OP_PONG:
                continue
            if opcode == OP_CLOSE:
                code = 1000
                reason = ""
                if len(payload) >= 2:
                    code = struct.unpack("!H", payload[:2])[0]
                    reason = payload[2:].decode("utf-8", errors="replace")
                raise WebSocketClosed(code, reason)

            if opcode != OP_CONT:
                msg_opcode = opcode
            elif msg_opcode is None:
                raise WebSocketClosed(1002, "unexpected continuation frame")

            total += len(payload)
            if total > max_bytes:
                raise WebSocketClosed(1009, "message exceeds max size")
            chunks.append(payload)
            if fin:
                return msg_opcode, b"".join(chunks) if len(chunks) > 1 else chunks[0]

    async def send_frame(self, opcode: int, payload: bytes, *, fin: bool = True) -> None:
        if self._closed:
            return
        raw = encode_frame(opcode, payload, fin=fin, masked=self.is_client)
        async with self._write_lock:
            if self._closed:
                return
            self.stream.write(raw)
            await self.stream.drain()

    async def send_text(self, text: str) -> None:
        await self.send_frame(OP_TEXT, text.encode("utf-8"))

    async def send_binary(self, data: bytes) -> None:
        await self.send_frame(OP_BINARY, data)

    async def close(self, code: int = 1000, reason: str = "") -> None:
        if self._closed:
            return
        self._closed = True
        try:
            payload = struct.pack("!H", code) + reason.encode("utf-8")[:120]
            raw = encode_frame(OP_CLOSE, payload, fin=True, masked=self.is_client)
            async with self._write_lock:
                self.stream.write(raw)
                await self.stream.drain()
        except Exception:
            pass
        try:
            await self.stream.close()
        except Exception:
            pass


def compute_ws_accept(sec_key: str) -> str:
    digest = hashlib.sha1((sec_key.strip() + WS_GUID).encode("ascii")).digest()
    return base64.b64encode(digest).decode("ascii")


async def accept_server_websocket(
    stream: AsyncByteStream,
    headers: dict[str, str],
    allowed_subprotocols: Optional[list[str]] = None,
) -> WebSocketConn:
    sec_key = headers.get("sec-websocket-key", "").strip()
    if not sec_key:
        raise ValueError("Missing Sec-WebSocket-Key")

    accept = compute_ws_accept(sec_key)
    req_protos = [p.strip() for p in headers.get("sec-websocket-protocol", "").split(",") if p.strip()]
    chosen = ""
    if req_protos:
        if allowed_subprotocols:
            for p in req_protos:
                if p in allowed_subprotocols:
                    chosen = p
                    break
        else:
            chosen = req_protos[0]

    resp_lines = [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        f"Sec-WebSocket-Accept: {accept}",
    ]
    if chosen:
        resp_lines.append(f"Sec-WebSocket-Protocol: {chosen}")
    resp_lines.append("")
    resp_lines.append("")

    stream.write("\r\n".join(resp_lines).encode("ascii"))
    await stream.drain()
    return WebSocketConn(stream, is_client=False, subprotocol=chosen)


async def open_client_websocket(
    stream: AsyncByteStream,
    *,
    host_header: str,
    path: str,
    subprotocol: str = "",
    extra_headers: Optional[dict[str, str]] = None,
) -> WebSocketConn:
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    expected_accept = compute_ws_accept(key)

    lines = [
        f"GET {path} HTTP/1.1",
        f"Host: {host_header}",
        "Upgrade: websocket",
        "Connection: Upgrade",
        f"Sec-WebSocket-Key: {key}",
        "Sec-WebSocket-Version: 13",
    ]
    if subprotocol:
        lines.append(f"Sec-WebSocket-Protocol: {subprotocol}")
    if extra_headers:
        for k, v in extra_headers.items():
            lines.append(f"{k}: {v}")
    lines.append("")
    lines.append("")

    stream.write("\r\n".join(lines).encode("ascii"))
    await stream.drain()

    raw_head = await stream.readuntil(b"\r\n\r\n")
    head_text = raw_head.decode("iso-8859-1")
    head_lines = head_text.split("\r\n")
    status_line = head_lines[0] if head_lines else ""
    parts = status_line.split(" ", 2)
    status_code = int(parts[1]) if len(parts) >= 2 and parts[1].isdigit() else 0
    resp_headers: dict[str, str] = {}
    for line in head_lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            resp_headers[k.strip().lower()] = v.strip()

    if status_code != 101:
        raise RuntimeError(f"Upstream WebSocket upgrade failed: {status_line}")
    if resp_headers.get("sec-websocket-accept", "") != expected_accept:
        raise RuntimeError("Upstream WebSocket Sec-WebSocket-Accept mismatch")

    return WebSocketConn(
        stream,
        is_client=True,
        subprotocol=resp_headers.get("sec-websocket-protocol", subprotocol),
    )
