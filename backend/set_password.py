#!/usr/bin/env python3
"""Set or update the Rex Web Gateway login username & password in backend/config.json."""

from __future__ import annotations

import getpass
import json
import pathlib
import secrets
import sys

from auth import hash_password

CONFIG_PATH = pathlib.Path(__file__).resolve().parent / "config.json"
EXAMPLE_PATH = pathlib.Path(__file__).resolve().parent / "config.example.json"


def main() -> None:
    if CONFIG_PATH.exists():
        cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    elif EXAMPLE_PATH.exists():
        cfg = json.loads(EXAMPLE_PATH.read_text(encoding="utf-8"))
    else:
        cfg = {"http_host": "127.0.0.1", "http_port": 8090, "hosts": []}

    current_user = cfg.get("username", "admin")
    user = input(f"Username [{current_user}]: ").strip() or current_user
    pw1 = getpass.getpass("New password: ")
    if len(pw1) < 6:
        print("Error: password must be at least 6 characters.", file=sys.stderr)
        sys.exit(1)
    pw2 = getpass.getpass("Confirm password: ")
    if pw1 != pw2:
        print("Error: passwords do not match.", file=sys.stderr)
        sys.exit(1)

    cfg["username"] = user
    cfg["password_hash"] = hash_password(pw1)
    if not cfg.get("session_secret"):
        cfg["session_secret"] = secrets.token_hex(32)

    CONFIG_PATH.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
    print(f"Saved credentials for '{user}' to {CONFIG_PATH}")
    print("Restart the Rex Web Gateway service for changes to take effect.")


if __name__ == "__main__":
    main()
