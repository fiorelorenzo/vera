"""The hosted Google accounts of an installation, one process each (LOR-766).

Runs as the entrypoint of the `gws-accounts` compose service, inside the Google Workspace MCP
image, with the rendered `gws-accounts.json`:

    {
      "tenant": "<id>",
      "tools": ["gmail", "drive", ...],
      "credentialsDir": "/run/assistant/credentials",
      "storeDir": "/app/store_creds",
      "accounts": [
        { "name": "gws-personal", "port": 8771, "clientFile": "google-oauth-personal.pat", "email": null }
      ]
    }

Every account is its own `guard.py` process: its own loopback port, its own OAuth client (the
JSON Google gives, `installed` or `web`, read from the credentials copy this container is given
and put in the child's environment only, never in a file of the store, in argv or in the parent's
environment), its own store under `<storeDir>/<name>/` and its own pin, so one account can never
answer for another. A child that dies is started again with a growing delay; the others are not
touched. `--plan` prints what would be started, without starting it (the test reads that).
"""

from __future__ import annotations

import argparse
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
GUARD = HERE / "guard.py"
PYTHON = os.environ.get("GWS_PYTHON", sys.executable)
MAX_DELAY = 30.0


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
    credentials_dir = Path(config.get("credentialsDir", "/run/assistant/credentials")) / tenant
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


def start(item: dict) -> subprocess.Popen:
    client_id, client_secret = read_client(item["client"])
    for sub in ("credentials", "logs"):
        (item["home"] / sub).mkdir(parents=True, exist_ok=True, mode=0o700)
    env = {**os.environ, **item["env"], "GOOGLE_OAUTH_CLIENT_ID": client_id, "GOOGLE_OAUTH_CLIENT_SECRET": client_secret}
    # The image's own `PORT` would win over WORKSPACE_MCP_PORT for a process that reads it first.
    env.pop("PORT", None)
    env["PYTHONPATH"] = os.pathsep.join(filter(None, ["/app", env.get("PYTHONPATH")]))
    return subprocess.Popen(item["argv"], env=env, cwd="/app")


def supervise(items: list[dict]) -> int:
    running: dict[str, subprocess.Popen] = {}
    delay = {item["name"]: 1.0 for item in items}
    retry_at = {item["name"]: 0.0 for item in items}
    started_at: dict[str, float] = {}
    stopping = False

    def stop(_signum, _frame):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    while not stopping:
        now = time.monotonic()
        for item in items:
            name = item["name"]
            child = running.get(name)
            if child is not None and child.poll() is None:
                # Healthy for a minute: forget past failures.
                if now - started_at[name] > 60:
                    delay[name] = 1.0
                continue
            if child is not None:
                print(f"gws-accounts: {name} exited with {child.returncode}; starting it again in {delay[name]:.0f}s", file=sys.stderr, flush=True)
                del running[name]
                retry_at[name] = now + delay[name]
                delay[name] = min(delay[name] * 2, MAX_DELAY)
            if now >= retry_at[name]:
                try:
                    running[name] = start(item)
                    started_at[name] = now
                    print(f"gws-accounts: {name} listening on 127.0.0.1:{item['port']}", file=sys.stderr, flush=True)
                except ConfigError as exc:
                    print(f"gws-accounts: {name} not started: {exc}", file=sys.stderr, flush=True)
                    retry_at[name] = now + delay[name]
                    delay[name] = min(delay[name] * 2, MAX_DELAY)
        time.sleep(1.0)

    for child in running.values():
        child.terminate()
    deadline = time.monotonic() + 15
    for child in running.values():
        try:
            child.wait(max(0.1, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            child.kill()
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
