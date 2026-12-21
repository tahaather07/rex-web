# Rex Web

> **Unofficial client:** Rex Web is an independent, community-built web client and gateway for [Rex](https://github.com/superlogical/rex) servers. It is not affiliated with or endorsed by Superlogical.

A multi-machine terminal PWA for desktop browsers, tablets, and phones — powered by `ghostty-web` (WebAssembly) with Mosh-style speculative local echo, animated split panes, terminal motion effects, Leaf file/Markdown/web previews, synced clipboard history, and a zero-dependency Python gateway speaking Rex's native WebSocket protocols directly.

## Architecture Overview

```
┌──────────────────────────────────────────────────────────┐
│  Desktop / Mobile Browser (PWA)                          │
│  • React + ghostty-web (WASM) + speculative local echo   │
│  • Animated split/floating panes, Nerd Font glyphs       │
│  • Leaf preview (files, Markdown, code, localhost/web)   │
│  • Synced clipboard history, command palette, keybar     │
└───────────────────────────┬──────────────────────────────┘
                            │ HTTPS + WSS (direct to Rex, or via Gateway)
                            ▼
┌──────────────────────────────────────────────────────────┐
│  Rex Web Gateway (backend/server.py, default 127.0.0.1:8090)
│  • Pure stdlib Python 3 asyncio HTTP + WebSocket proxy   │
│  • Tailscale-identity auth, or PBKDF2 + HMAC tokens      │
│  • Zero-overhead passthrough of:                         │
│      - rex.control.v1       (sessions, layouts, events)  │
│      - rex.data.terminal.v1 (raw PTY byte streams)       │
│      - rex.data.bytes.v1    (file upload/download)       │
└───────────┬───────────────────────┬──────────────────────┘
            │                       │
   Local Named Pipe /       SSH stdio bridge / WSS
      Unix Socket             over Tailscale
            │                       │
            ▼                       ▼
     [ local-host ]    [ linux-box ]   [ mac-laptop ]
       Rex Server        Rex Server      Rex Server
```

- **Backend (`backend/`)**: Pure Python 3 standard library (zero `pip install` dependencies). Proxies `rex.control.v1`, `rex.data.terminal.v1`, and `rex.data.bytes.v1` to local Rex servers (Unix socket / Windows Named Pipe) and remote Rex servers (SSH stdio tunnel or direct `ws://`/`wss://`), and serves the built frontend SPA.
- **Frontend (`frontend/`)**: Vite + React + TypeScript PWA (`ghostty-web` WASM terminal + self-hosted `Symbols Nerd Font Mono` glyphs). Works directly from the gateway or hosted statically (e.g., Vercel). Responsive desktop sidebar + animated split-pane workspace (`>= 768px`) and mobile session home + keyboard-aware terminal with `Ctrl / Alt / Esc / Tab / ↑↓←→` accessory bar (`< 768px`).

## Highlights

- **Animated Panes & Terminal Motion**: Flat layout engine keeps terminals mounted across splits, zooms, swaps, and floating overlays (no reconnect/rehydrate), paired with spring-eased cursor trail, typed-glyph ink-in, scroll slide, DEC 2026 synchronized-output hold, and `Snappy / Natural / Off` motion modes (respecting `prefers-reduced-motion`).
- **Self-Hosted Nerd Font Icons**: Bundles `SymbolsNerdFontMono-Regular.woff2` for powerline prompts, git status icons, and devicons without external font installs.
- **Leaf Preview Pane**: Slide-over remote file explorer (`list_dir` + `rex.data.bytes.v1` download), XSS-safe GFM Markdown, code, diff, PDF, and image viewer, plus a live localhost & external Web Preview toolbar.
- **Synced Clipboard History Modal**: Captures OSC 52 remote copies and local copy/paste events, synced via `/api/clipboard` (with `localStorage` fallback), featuring **All Devices** and per-device filter tabs, search, pin/unpin, copy, and one-click paste to the active terminal.
- **Native Rex Ergonomics**: Undo Close with toast bar, floating/resizable panes, live listening port pills, drag-and-drop/paste file uploads, tab drag reorder, inline rename, rich tooltips, and platform-aware shortcuts.

---

## Deployment Modes

Choose whichever mode fits your setup:

### Mode 1 — Tailnet Gateway Mode (Recommended: no password, nothing public)

The gateway binds **loopback only** (`127.0.0.1`), `tailscale serve` terminates TLS for your private tailnet, and authentication uses the `Tailscale-User-Login` header injected by `tailscale serve`. The gateway serves the built SPA directly, so open `https://<node>.<tailnet>.ts.net/` from any device on your tailnet with no login prompt.

```bash
# 1. Build the frontend SPA
cd frontend && bun install && bun run build    # or: npm install && npm run build

# 2. Configure the gateway on your host
cp backend/config.tailscale.example.json backend/config.json
# Edit backend/config.json:
#   "allowed_logins": ["you@example.com"]
#   "allowed_hosts":  ["my-host.your-tailnet.ts.net"]

# 3. Start the gateway and expose to your tailnet only (NOT tailscale funnel)
python3 backend/server.py
tailscale serve --bg --https=8443 http://127.0.0.1:8090
```

Find your login and MagicDNS name via `tailscale status --json`:
- `allowed_logins`: `User[Self.UserID].LoginName`
- `allowed_hosts`: `Self.DNSName` without the trailing dot (no scheme, no port, no wildcards)

On Windows, you can install a Task Scheduler startup job under your user account:
```powershell
powershell -ExecutionPolicy Bypass -File .\install_windows_autostart.ps1 -TailscaleMode
```

### Mode 2 — Direct Tailscale Mode (No gateway required)

If your machines run Rex's built-in Tailscale HTTPS listener (`rex-*` tsnet nodes), the frontend can connect directly from your browser over `wss://` with zero proxy hops:

1. Enable Rex's Tailscale listener on each machine:
   ```bash
   rex server install -- --tailscale --tailscale-hostname rex-my-pc --websocket-origin-pattern "https://your-app.example.com"
   ```
2. Open Rex Web (either locally or deployed to Vercel via `frontend/`), select **Direct URL** (e.g. `rex-my-pc.your-tailnet.ts.net`) or supply a read-only Tailscale API key (`devices:core:read`) to auto-discover `rex-*` devices.
   - Note: `frontend/api/tailscale-devices.ts` is a stateless Vercel serverless relay for Tailscale API device discovery. Set `ALLOWED_ORIGIN` in Vercel if calling it cross-origin; same-origin requests are allowed automatically.

### Mode 3 — Password Mode (Self-hosted gateway with PBKDF2 + HMAC tokens)

Password mode is the default (`"auth_mode": "password"`). The gateway binds `127.0.0.1:8090` by default and refuses to start on a non-loopback address until a password or API token is configured.

1. Create your config and set a password:
   ```bash
   cp backend/config.example.json backend/config.json
   python3 backend/set_password.py
   ```
   This stores a salted PBKDF2-SHA256 `password_hash` and random `session_secret` in `backend/config.json`.
2. If serving the frontend from a separate origin (e.g. Vercel), add that exact origin to `"allowed_origins"` in `backend/config.json` (CORS is disabled by default).
3. Start the gateway (or run `install_windows_autostart.ps1` on Windows / `start_windows.bat` for foreground auto-restart) and expose it behind your HTTPS reverse proxy or `tailscale funnel --bg --https=8443 http://127.0.0.1:8090`.

---

## Connecting Remote Hosts

In gateway mode, add machines in `backend/config.json` or via the **Machines & Settings** modal:

- **Tailscale auto-discovery**: The gateway queries `tailscale status --json` and probes online desktop peers for Rex over native HTTPS/WSS first, then SSH.
- **SSH over Tailscale (`transport: "ssh"`)**: Uses a multiplexed SSH stdio bridge to the remote machine's local Rex Unix socket (requires key-based SSH access and `rex` installed on the remote host):
  ```json
  {
    "id": "linux-box",
    "label": "Linux Server",
    "icon": "laptop",
    "platform": "linux",
    "transport": "ssh",
    "endpoint": "ssh://user@100.64.0.10"
  }
  ```
- **Direct Rex WebSocket (`transport: "wss"` / `"ws"`)**: Points directly at a Rex WebSocket listener (e.g. `wss://rex-linux-box.your-tailnet.ts.net`).

---

## Leaf Preview Proxy & Clipboard Sync

- **Port Preview (`/api/hosts/<host_id>/port/<port>/...`)**: Authenticated HTTP reverse proxy powering Leaf localhost preview for dev servers running on a connected Rex host. Self-proxying to the gateway's own loopback port is blocked (`403`). Set `"enable_port_proxy": false` in `backend/config.json` to disable it.
- **External Web Preview (`/api/web-proxy`)**: Opt-in external proxy for Leaf Web Preview — disabled by default (`"enable_web_proxy": false` returns `403`). To enable it, set `"enable_web_proxy": true` in `backend/config.json`. When enabled, targets are validated against SSRF (blocking loopback, RFC1918 private, link-local, CGNAT `100.64.0.0/10`, multicast, reserved, unspecified, and IPv4-mapped IPv6 addresses across initial DNS resolution and up to 5 redirects) and responses are served with a strict sandbox CSP (`sandbox allow-scripts allow-forms allow-popups`) without `allow-same-origin` or bearer token injection.
- **Clipboard Sync (`/api/clipboard`)**: Persists recent/pinned clipboard entries across devices in `backend/clipboard_history.json` (gitignored, overrideable via `REX_CLIPBOARD_PATH` or `clipboard_path`).

---

## Security Model

- **Single-user gateway trust model**: The gateway runs under your OS user account (accessing your local Rex socket and `~/.ssh` keys). Every authorized user can access every host the gateway can reach. In Tailscale mode, keep `allowed_logins` to a single login on a machine only you use.
- **Fail-closed defaults**:
  - Gateway binds `127.0.0.1` by default; non-loopback binds are rejected at startup unless authentication is configured (`password_hash`, `api_token`, or valid `auth_mode: "tailscale"`).
  - Unauthenticated local dev access (`password_hash: ""`) only works for direct loopback connections without `X-Forwarded-For` or `Tailscale-Funnel-Request` headers.
  - Tailscale mode enforces loopback peer, `allowed_logins`, `allowed_hosts`, absence of `Tailscale-Funnel-Request`, duplicate-header rejection, strict same-origin checks on WebSockets/non-GET requests, zero CORS headers, and full static CSP.
  - Password mode disables CORS unless `allowed_origins` is explicitly configured, ignores `X-Forwarded-For` from non-loopback peers (using only the rightmost valid IP from a loopback proxy for rate limiting), and emits baseline security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`) on static assets.
- **Secrets stay local**: `backend/config.json` and `backend/clipboard_history.json` are gitignored and should never be committed.

---

## Local Development & Tests

Make sure `rex` is installed and running locally (`rex status` or `rex whoami`).

```bash
# Terminal 1 — Start the Rex Web Gateway (127.0.0.1:8090)
python3 backend/server.py

# Terminal 2 — Start Vite dev server (localhost:5173, proxies /api and /ws to :8090)
cd frontend
bun install    # or: npm install
bun run dev    # or: npm run dev
```

Open `http://localhost:5173`.

**Running tests:**
```bash
# Backend unit tests
python3 -m unittest discover -s backend/tests -v

# Frontend unit tests & production build
cd frontend
bun test
bun run build
```

---

## Keyboard Shortcuts (Desktop)

| Shortcut | Action |
| --- | --- |
| `Cmd/Ctrl + K` | Open Command Palette |
| `Cmd/Ctrl + B` | Toggle Sidebar |
| `Cmd/Ctrl + T` | New Window in Active Session |
| `Cmd/Ctrl + D` | Split Pane Right |
| `Cmd/Ctrl + Shift + D` | Split Pane Down |

---

## License & Notices

Released under the [MIT License](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for attributions covering `ghostty-web` / Ghostty (`libghostty`), Nerd Fonts (`SymbolsNerdFontMono-Regular.woff2`), React, `motion`, `lucide-react`, and bundled/referenced fonts.
