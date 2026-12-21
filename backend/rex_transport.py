"""Native Rex Server transports: Unix socket, Windows Named Pipe, TCP/TLS, and SSH stdio bridge."""

from __future__ import annotations

import asyncio
import base64
import functools
import json
import os
import re
import shutil
import socket
import ssl
import subprocess
import sys
import urllib.parse
import weakref
import zlib
from typing import Any, Callable, Optional

from ws_proto import AsyncByteStream, WebSocketConn, open_client_websocket


class StreamReaderWriterAdapter:
    """Wraps asyncio (StreamReader, StreamWriter) as AsyncByteStream."""

    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self._reader = reader
        self._writer = writer

    async def read(self, n: int = 65536) -> bytes:
        return await self._reader.read(n)

    async def readexactly(self, n: int) -> bytes:
        return await self._reader.readexactly(n)

    async def readuntil(self, separator: bytes = b"\n") -> bytes:
        return await self._reader.readuntil(separator)

    def write(self, data: bytes) -> None:
        self._writer.write(data)

    async def drain(self) -> None:
        await self._writer.drain()

    async def close(self) -> None:
        try:
            self._writer.close()
            await self._writer.wait_closed()
        except Exception:
            pass


class SubprocessStdioStream:
    """Bridges an asyncio subprocess stdin/stdout (e.g. ssh remote socket tunnel) as AsyncByteStream."""

    def __init__(
        self,
        proc: asyncio.subprocess.Process,
        *,
        on_stderr_line: Optional[Callable[[str], None]] = None,
        win_ssh_target: Optional[str] = None,
        win_ssh_used_cache: bool = False,
    ) -> None:
        self._proc = proc
        assert proc.stdout is not None and proc.stdin is not None
        self._reader = proc.stdout
        self._writer = proc.stdin
        self._win_ssh_target = win_ssh_target
        self._win_ssh_used_cache = win_ssh_used_cache
        self._stderr_task: Optional[asyncio.Task[None]] = None
        if on_stderr_line is not None and proc.stderr is not None:
            self._stderr_task = asyncio.create_task(self._watch_stderr(proc.stderr, on_stderr_line))

    async def _watch_stderr(
        self,
        stderr: asyncio.StreamReader,
        callback: Callable[[str], None],
    ) -> None:
        try:
            while True:
                line = await stderr.readline()
                if not line:
                    break
                try:
                    callback(line.decode("utf-8", errors="replace").strip())
                except Exception:
                    pass
        except asyncio.CancelledError:
            pass
        except Exception:
            pass

    async def read(self, n: int = 65536) -> bytes:
        return await self._reader.read(n)

    async def readexactly(self, n: int) -> bytes:
        return await self._reader.readexactly(n)

    async def readuntil(self, separator: bytes = b"\n") -> bytes:
        return await self._reader.readuntil(separator)

    def write(self, data: bytes) -> None:
        self._writer.write(data)

    async def drain(self) -> None:
        await self._writer.drain()

    async def close(self) -> None:
        try:
            self._writer.close()
        except Exception:
            pass
        try:
            if self._proc.returncode is None:
                self._proc.terminate()
                try:
                    await asyncio.wait_for(self._proc.wait(), timeout=2.0)
                except asyncio.TimeoutError:
                    self._proc.kill()
        except Exception:
            pass
        if self._stderr_task is not None and not self._stderr_task.done():
            self._stderr_task.cancel()
            try:
                await self._stderr_task
            except Exception:
                pass


class WindowsNamedPipeStream:
    """Full-duplex overlapped Win32 Named Pipe client wrapped for asyncio (zero third-party deps)."""

    def __init__(self, handle: int) -> None:
        import ctypes
        from ctypes import wintypes

        self._ctypes = ctypes
        self._k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        self._k32.ReadFile.argtypes = [
            wintypes.HANDLE,
            wintypes.LPVOID,
            wintypes.DWORD,
            ctypes.POINTER(wintypes.DWORD),
            wintypes.LPVOID,
        ]
        self._k32.ReadFile.restype = wintypes.BOOL
        self._k32.WriteFile.argtypes = [
            wintypes.HANDLE,
            wintypes.LPCVOID,
            wintypes.DWORD,
            ctypes.POINTER(wintypes.DWORD),
            wintypes.LPVOID,
        ]
        self._k32.WriteFile.restype = wintypes.BOOL
        self._k32.GetOverlappedResult.argtypes = [
            wintypes.HANDLE,
            wintypes.LPVOID,
            ctypes.POINTER(wintypes.DWORD),
            wintypes.BOOL,
        ]
        self._k32.GetOverlappedResult.restype = wintypes.BOOL
        self._k32.CreateEventW.argtypes = [wintypes.LPVOID, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR]
        self._k32.CreateEventW.restype = wintypes.HANDLE
        self._k32.CloseHandle.argtypes = [wintypes.HANDLE]
        self._k32.CloseHandle.restype = wintypes.BOOL
        self._k32.CancelIoEx.argtypes = [wintypes.HANDLE, wintypes.LPVOID]
        self._k32.CancelIoEx.restype = wintypes.BOOL

        self._handle = handle
        self._buf = bytearray()
        self._pending_writes: list[bytes] = []
        self._closed = False

    @classmethod
    async def connect(cls, pipe_path: str) -> "WindowsNamedPipeStream":
        def _open() -> int:
            import ctypes
            from ctypes import wintypes

            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            k32.CreateFileW.argtypes = [
                wintypes.LPCWSTR,
                wintypes.DWORD,
                wintypes.DWORD,
                wintypes.LPVOID,
                wintypes.DWORD,
                wintypes.DWORD,
                wintypes.HANDLE,
            ]
            k32.CreateFileW.restype = wintypes.HANDLE

            GENERIC_READ = 0x80000000
            GENERIC_WRITE = 0x40000000
            OPEN_EXISTING = 3
            FILE_FLAG_OVERLAPPED = 0x40000000
            SECURITY_SQOS_PRESENT = 0x00100000
            SECURITY_IDENTIFICATION = 0x00010000
            INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

            h = k32.CreateFileW(
                pipe_path,
                GENERIC_READ | GENERIC_WRITE,
                0,
                None,
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                None,
            )
            if h == INVALID_HANDLE_VALUE or not h:
                err = ctypes.get_last_error()
                raise OSError(err, f"Failed to open Rex Windows named pipe {pipe_path} (WinError {err})")
            return int(h)

        handle = await asyncio.to_thread(_open)
        return cls(handle)

    def _make_overlapped(self) -> tuple[Any, int]:
        ctypes = self._ctypes
        from ctypes import wintypes

        class OVERLAPPED(ctypes.Structure):
            _fields_ = [
                ("Internal", ctypes.c_size_t),
                ("InternalHigh", ctypes.c_size_t),
                ("Offset", wintypes.DWORD),
                ("OffsetHigh", wintypes.DWORD),
                ("hEvent", wintypes.HANDLE),
            ]

        ev = self._k32.CreateEventW(None, True, False, None)
        ov = OVERLAPPED()
        ov.hEvent = ev
        return ov, int(ev)

    def _read_chunk_sync(self, n: int) -> bytes:
        ctypes = self._ctypes
        from ctypes import wintypes

        ERROR_IO_PENDING = 997
        ERROR_BROKEN_PIPE = 109
        ERROR_PIPE_NOT_CONNECTED = 233
        ERROR_OPERATION_ABORTED = 995

        buf = ctypes.create_string_buffer(n)
        read_n = wintypes.DWORD(0)
        ov, ev = self._make_overlapped()
        try:
            ok = self._k32.ReadFile(self._handle, buf, n, ctypes.byref(read_n), ctypes.byref(ov))
            if not ok:
                err = ctypes.get_last_error()
                if err == ERROR_IO_PENDING:
                    ok2 = self._k32.GetOverlappedResult(self._handle, ctypes.byref(ov), ctypes.byref(read_n), True)
                    if not ok2:
                        err2 = ctypes.get_last_error()
                        if err2 in (ERROR_BROKEN_PIPE, ERROR_PIPE_NOT_CONNECTED, ERROR_OPERATION_ABORTED):
                            return b""
                        raise OSError(err2, f"Named pipe GetOverlappedResult(read) failed: {err2}")
                elif err in (ERROR_BROKEN_PIPE, ERROR_PIPE_NOT_CONNECTED, ERROR_OPERATION_ABORTED):
                    return b""
                else:
                    raise OSError(err, f"Named pipe ReadFile failed: {err}")
            return buf.raw[: read_n.value]
        finally:
            self._k32.CloseHandle(ev)

    def _write_all_sync(self, data: bytes) -> None:
        ctypes = self._ctypes
        from ctypes import wintypes

        ERROR_IO_PENDING = 997
        view = memoryview(data)
        offset = 0
        while offset < len(data):
            chunk = bytes(view[offset:])
            written = wintypes.DWORD(0)
            ov, ev = self._make_overlapped()
            try:
                ok = self._k32.WriteFile(self._handle, chunk, len(chunk), ctypes.byref(written), ctypes.byref(ov))
                if not ok:
                    err = ctypes.get_last_error()
                    if err == ERROR_IO_PENDING:
                        ok2 = self._k32.GetOverlappedResult(self._handle, ctypes.byref(ov), ctypes.byref(written), True)
                        if not ok2:
                            err2 = ctypes.get_last_error()
                            raise OSError(err2, f"Named pipe GetOverlappedResult(write) failed: {err2}")
                    else:
                        raise OSError(err, f"Named pipe WriteFile failed: {err}")
                if written.value <= 0:
                    raise EOFError("Named pipe wrote 0 bytes")
                offset += written.value
            finally:
                self._k32.CloseHandle(ev)

    async def read(self, n: int = 65536) -> bytes:
        if self._buf:
            out = bytes(self._buf[:n])
            del self._buf[:n]
            return out
        if self._closed:
            return b""
        return await asyncio.to_thread(self._read_chunk_sync, max(4096, n))

    async def readexactly(self, n: int) -> bytes:
        while len(self._buf) < n:
            chunk = await asyncio.to_thread(self._read_chunk_sync, max(65536, n - len(self._buf)))
            if not chunk:
                partial = bytes(self._buf)
                self._buf.clear()
                raise asyncio.IncompleteReadError(partial, n)
            self._buf.extend(chunk)
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    async def readuntil(self, separator: bytes = b"\n") -> bytes:
        while True:
            idx = self._buf.find(separator)
            if idx != -1:
                end = idx + len(separator)
                out = bytes(self._buf[:end])
                del self._buf[:end]
                return out
            chunk = await asyncio.to_thread(self._read_chunk_sync, 65536)
            if not chunk:
                partial = bytes(self._buf)
                self._buf.clear()
                raise asyncio.IncompleteReadError(partial, None)
            self._buf.extend(chunk)

    def write(self, data: bytes) -> None:
        if not self._closed and data:
            self._pending_writes.append(data)

    async def drain(self) -> None:
        if self._closed or not self._pending_writes:
            return
        payload = b"".join(self._pending_writes)
        self._pending_writes.clear()
        await asyncio.to_thread(self._write_all_sync, payload)

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._k32.CancelIoEx(self._handle, None)
        except Exception:
            pass
        try:
            self._k32.CloseHandle(self._handle)
        except Exception:
            pass


# Semantic aliases for transport stream types
UnixByteStream = StreamReaderWriterAdapter
TcpTlsByteStream = StreamReaderWriterAdapter
SshSocketByteStream = SubprocessStdioStream


def find_rex_binary() -> Optional[str]:
    found = shutil.which("rex")
    if found:
        return found
    candidates = [
        r"C:\Program Files\Rex Server\rex.exe",
        os.path.expanduser(r"~\AppData\Local\Programs\Rex\rex.exe"),
        "/usr/bin/rex",
        "/usr/local/bin/rex",
        os.path.expanduser("~/.local/bin/rex"),
        "/opt/homebrew/bin/rex",
        "/Applications/Rex.app/Contents/MacOS/rex",
    ]
    for c in candidates:
        if os.path.isfile(c):
            return c
    return None


def discover_local_rex_endpoint() -> str:
    """Resolve the local machine's Rex Server endpoint via `rex whoami --json`."""
    rex_bin = find_rex_binary()
    if rex_bin:
        try:
            out = subprocess.check_output(
                [rex_bin, "whoami", "--json"],
                stderr=subprocess.DEVNULL,
                timeout=5,
            )
            data = json.loads(out.decode("utf-8"))
            ep = data.get("endpoint", "")
            if ep:
                return ep
        except Exception:
            pass

    if os.name == "nt":
        raise RuntimeError("Could not discover local Rex named pipe via `rex whoami --json`. Is Rex Server running?")
    uid = os.getuid()
    for candidate in (
        f"/run/user/{uid}/rex/server.sock",
        os.path.expanduser("~/.local/state/rex/server.sock"),
        os.path.expanduser("~/Library/Application Support/com.superlogical.rex/server.sock"),
        f"/tmp/rex-{uid}/server.sock",
    ):
        if os.path.exists(candidate):
            return f"unix://{candidate}"
    raise RuntimeError("Could not find local Rex Unix socket. Start Rex Server (`rex server start`) or set endpoint.")


REMOTE_SSH_BRIDGE_SCRIPT = (
    "import json,os,select,shutil,socket,subprocess,sys;"
    "ep=sys.argv[1] if len(sys.argv)>1 else '';"
    "if not ep or ep=='auto':"
    "  p=shutil.which('rex') or next((x for x in ['/usr/bin/rex','/usr/local/bin/rex','/opt/homebrew/bin/rex',os.path.expanduser('~/.local/bin/rex'),'/Applications/Rex.app/Contents/MacOS/rex'] if os.path.isfile(x)),'rex');"
    "  ep=json.loads(subprocess.check_output([p,'whoami','--json'],stderr=subprocess.DEVNULL).decode())['endpoint'];"
    "path=ep[7:] if ep.startswith('unix://') else ep;"
    "s=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM);s.connect(path);"
    "infd=sys.stdin.buffer.fileno();outfd=sys.stdout.buffer.fileno();sfd=s.fileno();"
    "os.set_blocking(infd,False);os.set_blocking(sfd,False);"
    "ib=bytearray();ob=bytearray();eof_in=False;"
    "while True:"
    "  r=[sfd]+([] if eof_in else [infd]);"
    "  w=([sfd] if ib else [])+([outfd] if ob else []);"
    "  rr,ww,_=select.select(r,w,[],30);"
    "  if infd in rr:"
    "    d=os.read(infd,65536);"
    "    if not d: eof_in=True; s.shutdown(socket.SHUT_WR)"
    "    else: ib.extend(d)"
    "  if sfd in rr:"
    "    d=s.recv(65536);"
    "    if not d: break"
    "    ob.extend(d)"
    "  if sfd in ww and ib:"
    "    n=s.send(ib); del ib[:n]"
    "  if outfd in ww and ob:"
    "    n=os.write(outfd,ob); del ob[:n]"
)


REMOTE_SSH_WINDOWS_BRIDGE_TEMPLATE = r"""
import ctypes, msvcrt, os, sys, threading
from ctypes import wintypes

msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)

def _norm(ep):
    if ep.startswith("npipe://"):
        raw = ep[8:].replace("/", "\\")
        while raw.startswith("\\\\\\"):
            raw = raw[1:]
        if not raw.startswith("\\\\"):
            raw = "\\\\" + raw.lstrip("\\")
        return raw
    return ep

def _discover():
    import json, shutil, subprocess
    cands = [
        shutil.which("rex"),
        r"C:\Program Files\Rex Server\rex.exe",
        os.path.expandvars(r"%LOCALAPPDATA%\Programs\Rex\rex.exe"),
        os.path.expanduser(r"~\AppData\Local\Programs\Rex\rex.exe"),
    ]
    rex_bin = next((c for c in cands if c and os.path.isfile(c)), "rex")
    out = subprocess.check_output([rex_bin, "whoami", "--json"], stderr=subprocess.DEVNULL, timeout=5)
    return _norm(json.loads(out.decode("utf-8"))["endpoint"])

ep = __REMOTE_ENDPOINT__
allow_refresh = __ALLOW_PIPE_REFRESH__
pipe_path = _discover() if (not ep or ep == "auto") else _norm(ep)

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
k32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
k32.CreateFileW.restype = wintypes.HANDLE
k32.ReadFile.argtypes = [wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID]
k32.ReadFile.restype = wintypes.BOOL
k32.WriteFile.argtypes = [wintypes.HANDLE, wintypes.LPCVOID, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID]
k32.WriteFile.restype = wintypes.BOOL
k32.GetOverlappedResult.argtypes = [wintypes.HANDLE, wintypes.LPVOID, ctypes.POINTER(wintypes.DWORD), wintypes.BOOL]
k32.GetOverlappedResult.restype = wintypes.BOOL
k32.CreateEventW.argtypes = [wintypes.LPVOID, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR]
k32.CreateEventW.restype = wintypes.HANDLE
k32.ResetEvent.argtypes = [wintypes.HANDLE]
k32.ResetEvent.restype = wintypes.BOOL
k32.CloseHandle.argtypes = [wintypes.HANDLE]
k32.CloseHandle.restype = wintypes.BOOL
k32.CancelIoEx.argtypes = [wintypes.HANDLE, wintypes.LPVOID]
k32.CancelIoEx.restype = wintypes.BOOL

class OVERLAPPED(ctypes.Structure):
    _fields_ = [
        ("Internal", ctypes.c_size_t),
        ("InternalHigh", ctypes.c_size_t),
        ("Offset", wintypes.DWORD),
        ("OffsetHigh", wintypes.DWORD),
        ("hEvent", wintypes.HANDLE),
    ]

infd = sys.stdin.fileno()
outfd = sys.stdout.fileno()

# Wait for the first client bytes before opening the named pipe so data is
# written immediately upon connect (Win32 ImpersonateNamedPipeClient requires
# client data to be readable on the pipe).
first_chunk = os.read(infd, 65536)
if not first_chunk:
    sys.exit(0)

INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
# FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION
h = k32.CreateFileW(pipe_path, 0xC0000000, 0, None, 3, 0x40110000, None)
if (h == INVALID_HANDLE_VALUE or not h) and allow_refresh and ep and ep != "auto":
    try:
        fresh = _discover()
        if fresh:
            h = k32.CreateFileW(fresh, 0xC0000000, 0, None, 3, 0x40110000, None)
            if h != INVALID_HANDLE_VALUE and h:
                if fresh != pipe_path:
                    sys.stderr.write(f"REX_PIPE_REFRESH:{fresh}\n")
                    sys.stderr.flush()
                pipe_path = fresh
    except Exception:
        pass
if h == INVALID_HANDLE_VALUE or not h:
    err = ctypes.get_last_error()
    sys.stderr.write(f"CreateFileW({pipe_path}) failed: {err}\n")
    sys.stderr.flush()
    sys.exit(2)

def write_pipe_all(data):
    mv = memoryview(data)
    off = 0
    ev = k32.CreateEventW(None, True, False, None)
    try:
        while off < len(data):
            k32.ResetEvent(ev)
            chunk = bytes(mv[off:])
            ov = OVERLAPPED()
            ov.hEvent = ev
            written = wintypes.DWORD(0)
            ok = k32.WriteFile(h, chunk, len(chunk), ctypes.byref(written), ctypes.byref(ov))
            if not ok:
                err = ctypes.get_last_error()
                if err == 997:
                    if not k32.GetOverlappedResult(h, ctypes.byref(ov), ctypes.byref(written), True):
                        return False
                else:
                    return False
            if written.value <= 0:
                return False
            off += written.value
        return True
    finally:
        k32.CloseHandle(ev)

if not write_pipe_all(first_chunk):
    k32.CloseHandle(h)
    sys.exit(3)

def pipe_to_stdout():
    buf = ctypes.create_string_buffer(65536)
    ev = k32.CreateEventW(None, True, False, None)
    try:
        while True:
            k32.ResetEvent(ev)
            ov = OVERLAPPED()
            ov.hEvent = ev
            nread = wintypes.DWORD(0)
            ok = k32.ReadFile(h, buf, 65536, ctypes.byref(nread), ctypes.byref(ov))
            if not ok:
                err = ctypes.get_last_error()
                if err == 997:
                    if not k32.GetOverlappedResult(h, ctypes.byref(ov), ctypes.byref(nread), True):
                        break
                else:
                    break
            if nread.value <= 0:
                break
            chunk = buf.raw[:nread.value]
            off = 0
            while off < len(chunk):
                w = os.write(outfd, chunk[off:])
                if w <= 0:
                    return
                off += w
    finally:
        k32.CloseHandle(ev)
        k32.CancelIoEx(h, None)
        k32.CloseHandle(h)
        os._exit(0)

t = threading.Thread(target=pipe_to_stdout, daemon=True)
t.start()

try:
    while True:
        data = os.read(infd, 65536)
        if not data:
            break
        if not write_pipe_all(data):
            break
finally:
    k32.CancelIoEx(h, None)
    k32.CloseHandle(h)
    os._exit(0)
""".strip()


# In-memory cache of Windows SSH remote peer runtime info:
# target -> (python_exe_path, pipe_path)
_remote_win_info_cache: dict[str, tuple[str, str]] = {}
_remote_win_ps_shell_targets: set[str] = set()
_remote_win_info_locks: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, dict[str, asyncio.Lock]] = (
    weakref.WeakKeyDictionary()
)


def _get_win_info_lock(target: str) -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    per_loop = _remote_win_info_locks.get(loop)
    if per_loop is None:
        per_loop = {}
        _remote_win_info_locks[loop] = per_loop
    lock = per_loop.get(target)
    if lock is None:
        lock = asyncio.Lock()
        per_loop[target] = lock
    return lock


@functools.lru_cache(maxsize=64)
def _build_windows_bridge_zb64(remote_endpoint: str, allow_pipe_refresh: bool) -> str:
    py_script = (
        REMOTE_SSH_WINDOWS_BRIDGE_TEMPLATE
        .replace("__REMOTE_ENDPOINT__", json.dumps(remote_endpoint))
        .replace("__ALLOW_PIPE_REFRESH__", "True" if allow_pipe_refresh else "False")
    )
    return base64.b64encode(zlib.compress(py_script.encode("utf-8"), 9)).decode("ascii")


def _build_windows_direct_python_command(
    python_exe: str,
    pipe_path: str,
    *,
    allow_pipe_refresh: bool = True,
    use_ps_call: bool = False,
) -> str:
    """Build a direct `python.exe -u -c` bridge command (no PowerShell cold-start)."""
    py_zb64 = _build_windows_bridge_zb64(pipe_path, allow_pipe_refresh)
    prefix = "& " if use_ps_call else ""
    return (
        f'{prefix}"{python_exe}" -u -c '
        f'"import base64,zlib;exec(zlib.decompress(base64.b64decode(\'{py_zb64}\')))"'
    )


def _build_windows_ssh_command(remote_endpoint: str) -> str:
    """Build a compact PowerShell -EncodedCommand (<5KB) that locates python.exe and bridges stdio <-> Rex named pipe."""
    py_zb64 = _build_windows_bridge_zb64(remote_endpoint, allow_pipe_refresh=(not remote_endpoint or remote_endpoint == "auto"))

    ps_script = (
        "$ProgressPreference='SilentlyContinue';"
        "$py=$null;"
        "foreach($c in 'python','python3','py'){"
        "$x=Get-Command $c -EA 0;if($x -and $x.Source -notmatch 'WindowsApps'){$py=$x.Source;break}"
        "}"
        "if(-not $py){"
        "$p=@('C:\\Users\\*\\AppData\\Local\\Programs\\Python\\Python*\\python.exe',"
        "'C:\\Python*\\python.exe','C:\\Program Files\\Python*\\python.exe');"
        "$f=Get-ChildItem $p -EA 0|Sort FullName -Desc|Select -First 1;"
        "if($f){$py=$f.FullName}"
        "}"
        "if(-not $py){[Console]::Error.WriteLine('python.exe not found');exit 1}"
        "$i=New-Object Diagnostics.ProcessStartInfo;"
        "$i.FileName=$py;"
        f"$i.Arguments='-u -c \"import base64,zlib;exec(zlib.decompress(base64.b64decode(''{py_zb64}'')))\"';"
        "$i.UseShellExecute=$false;"
        "$p=[Diagnostics.Process]::Start($i);$p.WaitForExit();exit $p.ExitCode"
    )
    ps_b64 = base64.b64encode(ps_script.encode("utf-16le")).decode("ascii")
    return f"powershell -NoProfile -NonInteractive -EncodedCommand {ps_b64}"


_WIN_DISCOVER_CMD_TEMPLATE = (
    "(for %c in (python.exe python3.exe py.exe) do "
    "@for /f \"delims=\" %i in ('where %c 2^>nul') do @echo PY=%i) & "
    "(for /d %d in (\"%LOCALAPPDATA%\\Programs\\Python\\Python*\" \"C:\\Python*\" \"C:\\Program Files\\Python*\") do "
    "@if exist \"%~d\\python.exe\" echo PY=%~d\\python.exe) & "
    "echo ---REX---"
)

_WIN_DISCOVER_REX_CMD = (
    " & (if exist \"C:\\Program Files\\Rex Server\\rex.exe\" (\"C:\\Program Files\\Rex Server\\rex.exe\" whoami --json) "
    "else if exist \"%LOCALAPPDATA%\\Programs\\Rex\\rex.exe\" (\"%LOCALAPPDATA%\\Programs\\Rex\\rex.exe\" whoami --json) "
    "else (rex whoami --json))"
)


def _build_windows_discover_ps_command(need_pipe: bool) -> str:
    rex_part = (
        "$rex=$null;"
        "foreach($r in @('C:\\Program Files\\Rex Server\\rex.exe',\"$env:LOCALAPPDATA\\Programs\\Rex\\rex.exe\")){"
        "if(Test-Path $r){$rex=$r;break}}"
        "if(-not $rex){$x=Get-Command rex -EA 0;if($x){$rex=$x.Source}}"
        "if($rex){& $rex whoami --json}"
        if need_pipe
        else ""
    )
    ps_script = (
        "$ProgressPreference='SilentlyContinue';"
        "$py=$null;"
        "foreach($c in 'python','python3','py'){"
        "$x=Get-Command $c -EA 0;if($x -and $x.Source -notmatch 'WindowsApps'){$py=$x.Source;break}"
        "}"
        "if(-not $py){"
        "$p=@('C:\\Users\\*\\AppData\\Local\\Programs\\Python\\Python*\\python.exe',"
        "'C:\\Python*\\python.exe','C:\\Program Files\\Python*\\python.exe');"
        "$f=Get-ChildItem $p -EA 0|Sort FullName -Desc|Select -First 1;"
        "if($f){$py=$f.FullName}"
        "}"
        "if($py){Write-Output ('PY='+$py)};"
        "Write-Output '---REX---';"
        + rex_part
    )
    ps_b64 = base64.b64encode(ps_script.encode("utf-16le")).decode("ascii")
    return f"powershell -NoProfile -NonInteractive -EncodedCommand {ps_b64}"


def _pick_best_windows_python(candidates: list[str]) -> Optional[str]:
    clean: list[str] = []
    seen: set[str] = set()
    for raw in candidates:
        p = raw.strip().strip('"')
        if not p or "windowsapps" in p.lower():
            continue
        low = p.lower()
        if low in seen:
            continue
        seen.add(low)
        clean.append(p)
    if not clean:
        return None

    def _sort_key(path: str) -> tuple[int, int, str]:
        base = os.path.basename(path.replace("\\", "/")).lower()
        is_direct_python = 0 if base.startswith("py.") else 1
        m = re.search(r"python(\d+)", path, re.IGNORECASE)
        ver = int(m.group(1)) if m else 0
        return (is_direct_python, ver, path.lower())

    return max(clean, key=_sort_key)


def _parse_windows_discover_output(
    stdout_text: str,
    remote_endpoint: str,
) -> tuple[Optional[str], Optional[str], bool]:
    """Parse discovery stdout into (python_exe, pipe_path, saw_marker)."""
    lines = stdout_text.splitlines()
    marker_idx = -1
    py_candidates: list[str] = []
    for idx, line in enumerate(lines):
        stripped = line.strip()
        if stripped == "---REX---":
            marker_idx = idx
            break
        if stripped.startswith("PY="):
            py_candidates.append(stripped[3:])

    python_exe = _pick_best_windows_python(py_candidates)
    if marker_idx == -1:
        return python_exe, None, False

    if remote_endpoint and remote_endpoint != "auto":
        return python_exe, _normalize_npipe_path(remote_endpoint), True

    tail = "\n".join(lines[marker_idx + 1 :])
    start = tail.find("{")
    end = tail.rfind("}")
    pipe_path: Optional[str] = None
    if start != -1 and end != -1 and end > start:
        try:
            data = json.loads(tail[start : end + 1])
            ep = str(data.get("endpoint") or "").strip()
            if ep:
                pipe_path = _normalize_npipe_path(ep)
        except Exception:
            pass
    return python_exe, pipe_path, True


async def _run_ssh_oneshot(ssh_base_args: list[str], remote_cmd: str, timeout_s: float = 8.0) -> tuple[int, str]:
    proc = await asyncio.create_subprocess_exec(
        *ssh_base_args,
        remote_cmd,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout_s)
    except asyncio.TimeoutError:
        try:
            proc.kill()
            await proc.wait()
        except Exception:
            pass
        return -1, ""
    return proc.returncode or 0, stdout.decode("utf-8", errors="replace")


async def _resolve_remote_windows_info(
    ssh_base_args: list[str],
    target: str,
    remote_endpoint: str,
    *,
    force_refresh: bool = False,
) -> Optional[tuple[str, str]]:
    """Resolve and cache `(python_exe_path, pipe_path)` for a Windows SSH peer."""
    if not force_refresh:
        cached = _remote_win_info_cache.get(target)
        if cached is not None:
            return cached

    need_pipe = not remote_endpoint or remote_endpoint == "auto"
    lock = _get_win_info_lock(target)
    async with lock:
        if not force_refresh:
            cached = _remote_win_info_cache.get(target)
            if cached is not None:
                return cached

        python_exe: Optional[str] = None
        pipe_path: Optional[str] = None

        # Fast path: run lightweight cmd.exe discovery (~50ms shell startup vs ~1200ms PowerShell)
        if target not in _remote_win_ps_shell_targets:
            cmd = _WIN_DISCOVER_CMD_TEMPLATE + (_WIN_DISCOVER_REX_CMD if need_pipe else "")
            _, out = await _run_ssh_oneshot(ssh_base_args, cmd)
            python_exe, pipe_path, saw_marker = _parse_windows_discover_output(out, remote_endpoint)
            if not saw_marker and out:
                # Default SSH shell may be PowerShell rather than cmd.exe
                _remote_win_ps_shell_targets.add(target)

        # Fallback: PowerShell discovery (handles non-standard Python paths or PowerShell DefaultShell)
        if not python_exe or (need_pipe and not pipe_path):
            ps_cmd = _build_windows_discover_ps_command(need_pipe)
            _, out = await _run_ssh_oneshot(ssh_base_args, ps_cmd, timeout_s=12.0)
            ps_py, ps_pipe, _ = _parse_windows_discover_output(out, remote_endpoint)
            python_exe = python_exe or ps_py
            pipe_path = pipe_path or ps_pipe

        if python_exe and pipe_path:
            _remote_win_info_cache[target] = (python_exe, pipe_path)
            return (python_exe, pipe_path)
        return None


def _ssh_control_args() -> list[str]:
    """On POSIX, reuse multiplexed SSH connections so subsequent control/data streams connect in <1s."""
    if os.name == "nt":
        return []
    try:
        uid = os.getuid()
        ctrl_dir = f"/tmp/rex-ssh-{uid}"
        os.makedirs(ctrl_dir, mode=0o700, exist_ok=True)
        return [
            "-o",
            "ControlMaster=auto",
            "-o",
            f"ControlPath={ctrl_dir}/%C",
            "-o",
            "ControlPersist=300",
        ]
    except Exception:
        return []


def _build_ssh_base_args(
    host_cfg: dict[str, Any],
    parsed: urllib.parse.ParseResult,
    target: str,
    ssh_alias: str,
) -> list[str]:
    ssh_args = [
        "ssh",
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "Compression=no",
        "-o",
        "ConnectTimeout=8",
        "-o",
        "ServerAliveInterval=30",
        "-o",
        "ServerAliveCountMax=3",
        *_ssh_control_args(),
    ]
    if parsed.port and not ssh_alias:
        ssh_args.extend(["-p", str(parsed.port)])
    ssh_key = host_cfg.get("ssh_key")
    if ssh_key:
        ssh_args.extend(["-i", os.path.expanduser(str(ssh_key))])
    ssh_args.append(target)
    return ssh_args


def _normalize_npipe_path(ep: str) -> str:
    # Converts "npipe:////./pipe/rex-..." -> "\\.\pipe\rex-..."
    if ep.startswith("npipe://"):
        raw = ep[len("npipe://") :]
        raw = raw.replace("/", "\\")
        while raw.startswith("\\\\\\"):
            raw = raw[1:]
        if not raw.startswith("\\\\"):
            raw = "\\\\" + raw.lstrip("\\")
        return raw
    return ep


async def open_rex_stream(
    host_cfg: dict[str, Any],
    *,
    _force_win_refresh: bool = False,
) -> tuple[AsyncByteStream, str]:
    """Open a raw bidirectional stream to a configured Rex Server. Returns (stream, host_header)."""
    transport = (host_cfg.get("transport") or "local").lower()
    endpoint = (host_cfg.get("endpoint") or "auto").strip()

    if transport == "local" or endpoint == "auto":
        if endpoint == "auto":
            endpoint = await asyncio.to_thread(discover_local_rex_endpoint)

    if endpoint.startswith("unix://"):
        sock_path = endpoint[len("unix://") :]
        reader, writer = await asyncio.open_unix_connection(sock_path)
        return StreamReaderWriterAdapter(reader, writer), "localhost"

    if endpoint.startswith("npipe://") or endpoint.startswith("\\\\.\\pipe\\"):
        pipe_path = _normalize_npipe_path(endpoint)
        stream = await WindowsNamedPipeStream.connect(pipe_path)
        return stream, "localhost"

    if transport == "ssh" or endpoint.startswith("ssh://"):
        parsed = urllib.parse.urlparse(endpoint if endpoint.startswith("ssh://") else f"ssh://{endpoint}")
        ssh_alias = str(host_cfg.get("ssh_alias") or "").strip()
        if ssh_alias:
            target = ssh_alias
        else:
            target = parsed.hostname or ""
            if parsed.username:
                target = f"{parsed.username}@{target}"
        if not target:
            raise ValueError(f"Invalid SSH endpoint: {endpoint}")

        ssh_base_args = _build_ssh_base_args(host_cfg, parsed, target, ssh_alias)
        ssh_args = list(ssh_base_args)

        remote_sock = parsed.path if parsed.path and parsed.path != "/" else "auto"
        if remote_sock.startswith("/npipe://"):
            remote_sock = remote_sock[1:]
        host_platform = str(host_cfg.get("platform") or host_cfg.get("os") or "").strip().lower()

        win_ssh_target: Optional[str] = None
        win_ssh_used_cache = False
        on_stderr_line: Optional[Callable[[str], None]] = None

        if host_platform == "windows":
            win_ssh_target = target
            win_ssh_used_cache = (not _force_win_refresh) and (target in _remote_win_info_cache)
            win_info = await _resolve_remote_windows_info(
                ssh_base_args,
                target,
                remote_sock,
                force_refresh=_force_win_refresh,
            )
            if win_info is not None:
                python_exe, cached_pipe = win_info
                is_auto_sock = not remote_sock or remote_sock == "auto"
                effective_pipe = cached_pipe if is_auto_sock else _normalize_npipe_path(remote_sock)
                ssh_args.append(
                    _build_windows_direct_python_command(
                        python_exe,
                        effective_pipe,
                        allow_pipe_refresh=is_auto_sock,
                        use_ps_call=(target in _remote_win_ps_shell_targets),
                    )
                )
                if is_auto_sock:
                    def _handle_win_stderr(line: str, _t: str = target, _py: str = python_exe) -> None:
                        if line.startswith("REX_PIPE_REFRESH:"):
                            fresh_pipe = line[len("REX_PIPE_REFRESH:") :].strip()
                            if fresh_pipe:
                                _remote_win_info_cache[_t] = (_py, fresh_pipe)
                    on_stderr_line = _handle_win_stderr
            else:
                ssh_args.append(_build_windows_ssh_command(remote_sock))
        else:
            py_b64 = base64.b64encode(REMOTE_SSH_BRIDGE_SCRIPT.encode("utf-8")).decode("ascii")
            sock_b64 = base64.b64encode(remote_sock.encode("utf-8")).decode("ascii")
            ssh_args.append(
                "sh -c 'PY=$(command -v python3 || command -v /opt/homebrew/bin/python3 || command -v /usr/local/bin/python3 || echo python3); "
                "exec \"$PY\" -u -c \"import base64,sys;c=base64.b64decode(sys.argv.pop(1));sys.argv[1]=base64.b64decode(sys.argv[1]).decode();exec(c)\" "
                f"\"$1\" \"$2\"' _ {py_b64} {sock_b64}"
            )

        proc = await asyncio.create_subprocess_exec(
            *ssh_args,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        return (
            SshSocketByteStream(
                proc,
                on_stderr_line=on_stderr_line,
                win_ssh_target=win_ssh_target,
                win_ssh_used_cache=win_ssh_used_cache,
            ),
            "localhost",
        )

    # HTTP / HTTPS / WS / WSS direct network endpoint (e.g. Tailscale Serve / Tailnet / LAN)
    if not any(endpoint.startswith(s) for s in ("http://", "https://", "ws://", "wss://")):
        default_scheme = "https" if transport in ("https", "wss") else "http"
        endpoint = f"{default_scheme}://{endpoint}"
    parsed = urllib.parse.urlparse(endpoint)
    use_tls = parsed.scheme in ("https", "wss")
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if use_tls else 80)
    ssl_ctx: Optional[ssl.SSLContext] = None
    if use_tls:
        ssl_ctx = ssl._create_unverified_context() if host_cfg.get("insecure_tls") else ssl.create_default_context()
        try:
            # RFC 6455 WebSocket upgrade runs over HTTP/1.1; prevent HTTP/2 ALPN negotiation on TLS peers.
            ssl_ctx.set_alpn_protocols(["http/1.1"])
        except Exception:
            pass

    if use_tls:
        reader, writer = await asyncio.open_connection(host, port, ssl=ssl_ctx, server_hostname=host)
    else:
        reader, writer = await asyncio.open_connection(host, port)
    sock = writer.get_extra_info("socket")
    if sock is not None:
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except Exception:
            pass
    default_port = 443 if use_tls else 80
    host_for_hdr = f"[{host}]" if ":" in host else host
    host_header = f"{host_for_hdr}:{port}" if (parsed.port and parsed.port != default_port) else host_for_hdr
    return StreamReaderWriterAdapter(reader, writer), host_header


async def open_rex_websocket(
    host_cfg: dict[str, Any],
    *,
    path: str,
    subprotocol: str,
) -> WebSocketConn:
    """Open a native Rex WebSocket (`/api/control` or `/api/data`) to the given host."""
    stream, host_header = await open_rex_stream(host_cfg)
    try:
        return await open_client_websocket(
            stream,
            host_header=host_header,
            path=path,
            subprotocol=subprotocol,
        )
    except Exception:
        await stream.close()
        win_target = getattr(stream, "_win_ssh_target", None)
        used_cache = bool(getattr(stream, "_win_ssh_used_cache", False))
        if not (win_target and used_cache):
            raise
        # Cached Windows SSH python/pipe launch failed; refresh discovery once and retry.
        _remote_win_info_cache.pop(win_target, None)
        retry_stream, retry_host_header = await open_rex_stream(host_cfg, _force_win_refresh=True)
        try:
            return await open_client_websocket(
                retry_stream,
                host_header=retry_host_header,
                path=path,
                subprotocol=subprotocol,
            )
        except Exception:
            await retry_stream.close()
            raise


async def probe_rex_host(host_cfg: dict[str, Any], timeout_s: float = 4.0) -> dict[str, Any]:
    """Connect over native `rex.control.v1`, exchange hello/welcome, and read server status + sessions."""
    loop = asyncio.get_running_loop()
    t0 = loop.time()
    ws: Optional[WebSocketConn] = None
    try:
        ws = await asyncio.wait_for(
            open_rex_websocket(host_cfg, path="/api/control", subprotocol="rex.control.v1"),
            timeout=timeout_s,
        )
        hello = {
            "type": "hello",
            "api_revision": 41,
            "api_min_revision": 0,
            "client": {"kind": "app", "platform": "web", "name": "rex-web-gateway", "version": "1.0.0"},
        }
        await ws.send_text(json.dumps(hello))
        _, raw_welcome = await asyncio.wait_for(ws.recv_message(), timeout=timeout_s)
        welcome = json.loads(raw_welcome.decode("utf-8"))

        await ws.send_text(json.dumps({"type": "request", "id": "probe-1", "method": "server.status"}))
        await ws.send_text(json.dumps({"type": "request", "id": "probe-2", "method": "server.version"}))
        status_payload: dict[str, Any] = {}
        version_payload: dict[str, Any] = {}
        got_status = False
        got_version = False
        while not (got_status and got_version):
            _, raw = await asyncio.wait_for(ws.recv_message(), timeout=timeout_s)
            msg = json.loads(raw.decode("utf-8"))
            if msg.get("type") in ("response", "error"):
                if msg.get("id") == "probe-1":
                    status_payload = msg.get("payload") or {}
                    got_status = True
                elif msg.get("id") == "probe-2":
                    version_payload = msg.get("payload") or {}
                    got_version = True

        tailscale_rex_url = ""
        ts_info = status_payload.get("tailscale") if isinstance(status_payload.get("tailscale"), dict) else {}
        if ts_info:
            https_info = ts_info.get("https") if isinstance(ts_info.get("https"), dict) else {}
            tailscale_rex_url = str(
                ts_info.get("url")
                or https_info.get("url")
                or ts_info.get("endpoint")
                or https_info.get("endpoint")
                or ""
            ).strip()
            if not tailscale_rex_url:
                ts_dns = str(ts_info.get("dns_name") or ts_info.get("fqdn") or "").strip().rstrip(".")
                if ts_dns:
                    tailscale_rex_url = f"https://{ts_dns}"
        if not tailscale_rex_url:
            for listener in status_payload.get("listeners") or []:
                if isinstance(listener, dict):
                    lep = str(listener.get("endpoint") or "").strip()
                    if lep.startswith("https://"):
                        tailscale_rex_url = lep
                        break

        rtt_ms = round((loop.time() - t0) * 1000, 1)
        result: dict[str, Any] = {
            "online": True,
            "rtt_ms": rtt_ms,
            "rex_version": version_payload.get("rex_version") or status_payload.get("rex_version", ""),
            "api_revision": welcome.get(
                "api_revision",
                status_payload.get("api_revision", version_payload.get("api_revision", 0)),
            ),
            "session_count": status_payload.get("session_count", 0),
            "host_id": status_payload.get("host_id", ""),
            "account": status_payload.get("account", ""),
            "error": None,
        }
        if tailscale_rex_url:
            result["tailscale_rex_url"] = tailscale_rex_url
        return result
    except Exception as exc:
        return {
            "online": False,
            "rtt_ms": None,
            "rex_version": "",
            "api_revision": 0,
            "session_count": 0,
            "host_id": "",
            "account": "",
            "error": str(exc),
        }
    finally:
        if ws is not None:
            await ws.close(1000, "probe done")
