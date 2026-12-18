"""The hosted Telegram accounts of an installation, one telegram-mcp process each, started on the first call.

Runs as the entrypoint of the `telegram-mcp` compose service, inside the telegram-mcp image, with the rendered `telegram/accounts.json`:

    {
      "dataDir": "/app/data",
      "accounts": [
        { "account": "ann", "port": 8801, "expectedUsername": null }
      ]
    }

Every account is a person's own Telegram login and its own `main.py` process: its own port on the container's network (the gate routes a person's bearer to it), its own directory of the
data volume (`<dataDir>/<account>/`: the Telethon session, the aliases and the transcript cache), and the installation's one API id and hash from the environment. Nothing of one account
is in another's directory or environment, so one person's process can never answer with another's login.

The process of an account does not run until it is wanted. This supervisor listens on each account's port itself (`lazyproxy.py`, on every interface of the container's network, where the gate
reaches it), starts that account's `main.py` when the first request arrives (on the loopback, on a port of the OS's choosing), holds the request until the process listens and pipes it through, and
stops the process once no connection has been open and nothing has been sent for `TELEGRAM_ACCOUNT_IDLE_SECONDS` (default 600; 0 never stops it). A start that fails answers the client 503 and is
tried again by the next connection; a process that dies starts again the same way. The gate's bearer check is not here and is unchanged: no bearer of the gate is in the environment of a process.

An account whose session file does not exist (what signing in from the Connections page makes: `pair.py` writes it, then `linked.json` beside it) has nothing to run, since upstream refuses to
prompt over a transport: a request to it is answered 503 and starts nothing. A sign-in that is made again replaces the session, which is told by `linked.json` changing: that account's running
process is stopped, and the next request starts it on the new session. The accounts file is read again whenever it changes, so a person added or removed in Settings opens or closes one
listener and leaves the others alone. `--plan` prints what would be started, without starting it (the test reads that).
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import lazyproxy  # noqa: E402  (the module beside this file)

APP_DIR = Path(os.environ.get("TELEGRAM_MCP_APP_DIR", "/app"))
PYTHON = os.environ.get("TELEGRAM_MCP_PYTHON", sys.executable)
# What the gate is given and a process of an account must not be: the bearers of every person.
WITHHELD = ("TELEGRAM_MCP_TOKEN_", "TELEGRAM_MCP_USER_TOKEN_")
# What configures this supervisor and is not the process's business.
SUPERVISOR_SETTINGS = ("TELEGRAM_ACCOUNT_IDLE_SECONDS", "TELEGRAM_ACCOUNT_START_TIMEOUT")


class ConfigError(Exception):
    pass


def plan(config: dict) -> list[dict]:
    """What to start for each account: its argv, its environment and its directory (the keys of the application are not in it)."""
    data = Path(config.get("dataDir", "/app/data"))
    seen_ports: set[int] = set()
    seen_accounts: set[str] = set()
    out = []
    for entry in config["accounts"]:
        account = entry["account"]
        port = int(entry["port"])
        if account in seen_accounts:
            raise ConfigError(f"account {account} is listed twice")
        if port in seen_ports:
            raise ConfigError(f"port {port} is used by two accounts")
        seen_accounts.add(account)
        seen_ports.add(port)
        home = data / account
        # MCP_HOST and MCP_PORT are the process's own and are set when it starts: its port is the OS's choice each time, since the account's is this supervisor's.
        env = {
            "MCP_TRANSPORT": "http",
            "TELEGRAM_SESSION_NAME": str(home / "telegram"),
            "TELEGRAM_ALIASES_FILE": str(home / "aliases.json"),
            "TELEGRAM_TRANSCRIPT_CACHE_DIR": str(home / "transcripts"),
            "HOME": "/tmp",
        }
        if entry.get("expectedUsername"):
            env["TELEGRAM_EXPECTED_USERNAME"] = entry["expectedUsername"]
        out.append({"account": account, "port": port, "argv": [PYTHON, "main.py"], "env": env, "home": home})
    return out


def environment(item: dict) -> dict:
    env = {k: v for k, v in os.environ.items() if not k.startswith(WITHHELD) and k not in ("TELEGRAM_EXPECTED_USERNAME", *SUPERVISOR_SETTINGS)}
    env.update(item["env"])
    return env


def signed_in(item: dict) -> bool:
    return (item["home"] / "telegram.session").is_file()


def marker(item: dict) -> float:
    """When the account was last signed in from Settings (0 when never): the process of an account that is signed in again is restarted when this moves."""
    try:
        return (item["home"] / "linked.json").stat().st_mtime
    except OSError:
        return 0.0


def start(item: dict, avoid: "set[int]" = frozenset()) -> "tuple[subprocess.Popen, tuple[str, int]]":
    """Start upstream's server for one account, on the loopback and a free port that no other account's process has been given (`avoid`); the process and the address it listens on."""
    item["home"].mkdir(parents=True, exist_ok=True, mode=0o700)
    (item["home"] / "transcripts").mkdir(exist_ok=True, mode=0o700)
    port = lazyproxy.free_loopback_port(avoid)
    env = {**environment(item), "MCP_HOST": "127.0.0.1", "MCP_PORT": str(port)}
    return subprocess.Popen(item["argv"], env=env, cwd=str(APP_DIR)), ("127.0.0.1", port)


def log(text: str) -> None:
    print(f"telegram-accounts: {text}", file=sys.stderr, flush=True)


def load(path: Path) -> list[dict]:
    return plan(json.loads(path.read_text()))


def supervise(path: Path) -> int:
    idle = lazyproxy.env_seconds("TELEGRAM_ACCOUNT_IDLE_SECONDS", lazyproxy.DEFAULT_IDLE)
    start_timeout = lazyproxy.env_seconds("TELEGRAM_ACCOUNT_START_TIMEOUT", lazyproxy.DEFAULT_START_TIMEOUT)
    items = {item["account"]: item for item in load(path)}
    seen_config = path.stat().st_mtime
    marks: dict[str, float] = {}

    def begin(item: dict):
        marks[item["account"]] = marker(item)
        # The ports the other accounts' processes were given: one that is still starting has not bound its port, and a port it is about to bind must not be given to this one too.
        taken = {other.upstream[1] for other in accounts.values() if other.child is not None and other.upstream is not None}
        return start(item, taken)

    def make(item: dict) -> lazyproxy.LazyAccount:
        account = item["account"]
        return lazyproxy.LazyAccount(
            account,
            ("0.0.0.0", item["port"]),
            lambda: begin(item),
            idle=idle,
            start_timeout=start_timeout,
            log=log,
            refuse=lambda: None if signed_in(item) else f"the Telegram account {account} is not signed in",
            # An account signed in again: its process, if it runs, is on the old session.
            stale=lambda: marker(item) != marks.get(account, 0.0),
        )

    accounts = {account: make(item) for account, item in items.items()}

    async def reload() -> None:
        nonlocal items, seen_config
        try:
            changed = path.stat().st_mtime
        except OSError:
            return
        if changed == seen_config:
            return
        seen_config = changed
        try:
            fresh = {item["account"]: item for item in load(path)}
        except (ConfigError, ValueError, KeyError) as exc:
            log(f"the accounts file is not usable, keeping the ones it had: {exc}")
            return
        for account in list(accounts):
            # An account that left the file, or whose port or pinned username moved, is closed; it listens again below on what the file says now.
            if account not in fresh or fresh[account]["port"] != items[account]["port"] or fresh[account]["env"] != items[account]["env"]:
                log(f"{account}: stopping, its entry changed")
                await accounts.pop(account).close()
        items = fresh
        for account, item in fresh.items():
            if account not in accounts:
                accounts[account] = make(item)

    asyncio.run(lazyproxy.serve(accounts, hook=reload))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Run the hosted Telegram accounts of an installation")
    parser.add_argument("--config", required=True)
    parser.add_argument("--plan", action="store_true", help="print what would be started and exit")
    args = parser.parse_args()
    path = Path(args.config)
    try:
        items = load(path)
    except ConfigError as exc:
        print(f"telegram-accounts: {exc}", file=sys.stderr)
        return 2
    if args.plan:
        print(json.dumps([{**item, "home": str(item["home"])} for item in items], indent=2))
        return 0
    if not items:
        print("telegram-accounts: no account configured", file=sys.stderr)
        return 2
    return supervise(path)


if __name__ == "__main__":
    sys.exit(main())
