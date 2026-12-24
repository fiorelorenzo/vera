"""The hosted Google accounts of an installation, one process each, started on the first call.

Runs as the entrypoint of the `gws-accounts` compose service, inside the Google Workspace MCP
image, with the rendered `gws-accounts.json`:

    {
      "tenant": "<id>",
      "tools": ["gmail", "drive", ...],
      "credentialsDir": "/run/vera/credentials",
      "storeDir": "/app/store_creds",
      "accounts": [
        { "name": "gws-personal", "port": 8771, "clientFile": "google-oauth-personal.pat", "email": null }
      ]
    }

Every account is its own `guard.py` process: its own loopback port, its own OAuth client (the
JSON Google gives, `installed` or `web`, read from the credentials copy this container is given
and put in the child's environment only, never in a file of the store, in argv or in the parent's
environment), its own store under `<storeDir>/<name>/` and its own pin, so one account can never
answer for another.

An account's process does not run until it is wanted. This supervisor listens on each account's
port itself (`lazyproxy.py`), starts that account's `guard.py` when the first request arrives,
holds the request until the process listens and pipes it through, and stops the process once no
connection has been open and nothing has been sent for `GWS_ACCOUNT_IDLE_SECONDS` (default 600; 0
never stops it). The process listens on the same port on another loopback address (`free_host`), so
every address it builds for itself (the sign-in's redirect, the attachment links) still names the
port of the account. The process is started exactly as an always-on one was (same argv, same
environment, same guard) apart from that bind address. A start that fails answers the client 503
and is tried again by the next connection; a process that dies starts again the same way. A
container health check (`GET /health`) is answered by the supervisor while the process is not
running, and by the process when it is, without waking or keeping awake an account.
`--plan` prints what would be started, without starting it (the test reads that).
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import socket
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import lazyproxy  # noqa: E402  (the module beside this file)

GUARD = HERE / "guard.py"
PYTHON = os.environ.get("GWS_PYTHON", sys.executable)
APP_DIR = os.environ.get("GWS_APP_DIR", "/app")
# Where an account's process may listen: the same port as the account's, on another loopback address, so the supervisor can own the account's own.
CHILD_HOSTS = tuple(f"127.0.0.{n}" for n in range(2, 255))


class ConfigError(Exception):
    pass


def read_client(path: Path) -> tuple[str, str]:
    """The client id and secret out of a Google OAuth client JSON."""
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        raise ConfigError(f"the OAuth client file {path.name} is not in the credentials this container was given") from None
    except (OSError, ValueError) as exc:
        raise ConfigError(f"the OAuth client file {path.name} is not readable JSON: {exc}") from None
    key = "installed" if "installed" in data else "web" if "web" in data else None
    if key is None:
        raise ConfigError(f"the OAuth client file {path.name} has neither 'installed' nor 'web' (found {sorted(data)})")
    for field in ("client_id", "client_secret"):
        if not data[key].get(field):
            raise ConfigError(f"the OAuth client file {path.name} has no {field}")
    return data[key]["client_id"], data[key]["client_secret"]


def plan(config: dict) -> list[dict]:
    """What to start for each account: its argv, its environment (the secret withheld) and its directories."""
    accounts = config["accounts"]
    store = Path(config.get("storeDir", "/app/store_creds"))
    tenant = config["tenant"]
    credentials_dir = Path(config.get("credentialsDir", "/run/vera/credentials")) / tenant
    seen: set[int] = set()
    out = []
    for account in accounts:
        port = int(account["port"])
        if port in seen:
            raise ConfigError(f"port {port} is used by two accounts")
        seen.add(port)
        name = account["name"]
        home = store / name
        env = {
            "WORKSPACE_MCP_HOST": "127.0.0.1",
            "WORKSPACE_MCP_PORT": str(port),
            # The base of the redirect address a first consent comes back to (`http://localhost:<port>/oauth2callback`).
            "WORKSPACE_MCP_BASE_URI": "http://localhost",
            "WORKSPACE_MCP_CREDENTIALS_DIR": str(home / "credentials"),
            "WORKSPACE_MCP_LOG_DIR": str(home / "logs"),
            "OAUTHLIB_INSECURE_TRANSPORT": "1",
            "GWS_GUARD_MOUNT_NAME": name,
            "GWS_GUARD_SIBLING_ROOT": str(store),
        }
        if account.get("email"):
            env["GWS_GUARD_PINNED_EMAIL"] = account["email"]
        argv = [PYTHON, str(GUARD), "--transport", "streamable-http", "--tools", *config["tools"]]
        out.append({"name": name, "port": port, "argv": argv, "env": env, "home": home, "client": credentials_dir / account["clientFile"]})
    return out


def free_host(port: int) -> str:
    """The first loopback address of `CHILD_HOSTS` on which `port` can be bound now.

    The image's `main.py` tries a plain bind (no SO_REUSEADDR) before it serves and exits when that fails, which it does for about a minute on the address of a process that was just
    stopped with connections open (TIME_WAIT). The port cannot change (it is in the redirect address of a consent), so the address does.
    """
    for host in CHILD_HOSTS:
        with socket.socket() as probe:
            try:
                probe.bind((host, port))
            except OSError:
                continue
        return host
    raise RuntimeError(f"port {port} is taken on every loopback address")


def start(item: dict) -> "tuple[subprocess.Popen, tuple[str, int]]":
    """Start the guard of one account; the process and the address it listens on."""
    client_id, client_secret = read_client(item["client"])
    for sub in ("credentials", "logs"):
        (item["home"] / sub).mkdir(parents=True, exist_ok=True, mode=0o700)
    host = free_host(item["port"])
    env = {**os.environ, **item["env"], "WORKSPACE_MCP_HOST": host, "GOOGLE_OAUTH_CLIENT_ID": client_id, "GOOGLE_OAUTH_CLIENT_SECRET": client_secret}
    # The image's own `PORT` would win over WORKSPACE_MCP_PORT for a process that reads it first.
    env.pop("PORT", None)
    # What this supervisor is configured with is not the process's business.
    env.pop("GWS_ACCOUNT_IDLE_SECONDS", None)
    env.pop("GWS_ACCOUNT_START_TIMEOUT", None)
    env["PYTHONPATH"] = os.pathsep.join(filter(None, [APP_DIR, env.get("PYTHONPATH")]))
    return subprocess.Popen(item["argv"], env=env, cwd=APP_DIR), (host, item["port"])


def log(text: str) -> None:
    print(f"gws-accounts: {text}", file=sys.stderr, flush=True)


def supervise(items: list[dict]) -> int:
    idle = lazyproxy.env_seconds("GWS_ACCOUNT_IDLE_SECONDS", lazyproxy.DEFAULT_IDLE)
    start_timeout = lazyproxy.env_seconds("GWS_ACCOUNT_START_TIMEOUT", lazyproxy.DEFAULT_START_TIMEOUT)
    accounts = {
        item["name"]: lazyproxy.LazyAccount(
            item["name"],
            ("127.0.0.1", item["port"]),
            lambda item=item: start(item),
            idle=idle,
            start_timeout=start_timeout,
            log=log,
            probe=b"GET /health ",
        )
        for item in items
    }
    asyncio.run(lazyproxy.serve(accounts))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Run the hosted Google accounts of an installation")
    parser.add_argument("--config", required=True)
    parser.add_argument("--plan", action="store_true", help="print what would be started and exit")
    args = parser.parse_args()
    config = json.loads(Path(args.config).read_text())
    try:
        items = plan(config)
    except ConfigError as exc:
        print(f"gws-accounts: {exc}", file=sys.stderr)
        return 2
    if args.plan:
        print(json.dumps([{**item, "home": str(item["home"]), "client": str(item["client"])} for item in items], indent=2))
        return 0
    if not items:
        print("gws-accounts: no account configured", file=sys.stderr)
        return 2
    return supervise(items)


if __name__ == "__main__":
    sys.exit(main())
