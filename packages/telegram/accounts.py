"""The hosted Telegram accounts of an installation, one telegram-mcp process each (LOR-937).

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

An account is started once its session file exists, which is what signing in from the Connections page makes (`pair.py` writes it, then `linked.json` beside it): until then there is
nothing to run, since upstream refuses to prompt over a transport. A sign-in that is made again replaces the session, which is told by `linked.json` changing: that account's process is
started again on the new session. The accounts file is read again whenever it changes, so a person added or removed in Settings starts or stops one process and leaves the others alone.
A process that dies is started again with a growing delay. `--plan` prints what would be started, without starting it (the test reads that).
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

MAX_DELAY = 30.0
APP_DIR = Path(os.environ.get("TELEGRAM_MCP_APP_DIR", "/app"))
PYTHON = os.environ.get("TELEGRAM_MCP_PYTHON", sys.executable)
# What the gate is given and a process of an account must not be: the bearers of every person.
WITHHELD = ("TELEGRAM_MCP_TOKEN_", "TELEGRAM_MCP_USER_TOKEN_")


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
        env = {
            "MCP_TRANSPORT": "http",
            "MCP_HOST": "0.0.0.0",
            "MCP_PORT": str(port),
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
    env = {k: v for k, v in os.environ.items() if not k.startswith(WITHHELD) and k != "TELEGRAM_EXPECTED_USERNAME"}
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


def start(item: dict) -> subprocess.Popen:
    item["home"].mkdir(parents=True, exist_ok=True, mode=0o700)
    (item["home"] / "transcripts").mkdir(exist_ok=True, mode=0o700)
    return subprocess.Popen(item["argv"], env=environment(item), cwd=str(APP_DIR))


def stop(child: subprocess.Popen) -> None:
    child.terminate()
    try:
        child.wait(10)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()


def log(text: str) -> None:
    print(f"telegram-accounts: {text}", file=sys.stderr, flush=True)


def load(path: Path) -> list[dict]:
    return plan(json.loads(path.read_text()))


def supervise(path: Path) -> int:
    items = {item["account"]: item for item in load(path)}
    seen_config = path.stat().st_mtime
    running: dict[str, subprocess.Popen] = {}
    marks: dict[str, float] = {}
    started_at: dict[str, float] = {}
    delay: dict[str, float] = {}
    retry_at: dict[str, float] = {}
    stopping = False

    def on_signal(_signum, _frame):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    while not stopping:
        now = time.monotonic()
        try:
            changed = path.stat().st_mtime
        except OSError:
            changed = seen_config
        if changed != seen_config:
            seen_config = changed
            try:
                fresh = {item["account"]: item for item in load(path)}
            except (ConfigError, ValueError, KeyError) as exc:
                log(f"the accounts file is not usable, keeping the ones it had: {exc}")
                fresh = items
            for account, child in list(running.items()):
                # A process whose account left the file, or whose port or pinned username moved, is stopped; it starts again below on what the file says now.
                if account not in fresh or fresh[account]["port"] != items[account]["port"] or fresh[account]["env"] != items[account]["env"]:
                    log(f"{account}: stopping, its entry changed")
                    stop(child)
                    del running[account]
            items = fresh
        for account, item in items.items():
            child = running.get(account)
            if child is not None and child.poll() is None:
                if marker(item) != marks.get(account, 0.0):
                    log(f"{account}: signed in again, restarting it on the new session")
                    stop(child)
                    del running[account]
                    retry_at[account] = 0.0
                    delay[account] = 1.0
                elif now - started_at[account] > 60:
                    delay[account] = 1.0
                    continue
                else:
                    continue
            elif child is not None:
                log(f"{account}: exited with {child.returncode}; starting it again in {delay.get(account, 1.0):.0f}s")
                del running[account]
                retry_at[account] = now + delay.get(account, 1.0)
                delay[account] = min(delay.get(account, 1.0) * 2, MAX_DELAY)
            if not signed_in(item):
                continue
            if now >= retry_at.get(account, 0.0):
                try:
                    marks[account] = marker(item)
                    running[account] = start(item)
                    started_at[account] = now
                    log(f"{account} listening on port {item['port']}")
                except OSError as exc:
                    log(f"{account} not started: {exc}")
                    retry_at[account] = now + delay.get(account, 1.0)
                    delay[account] = min(delay.get(account, 1.0) * 2, MAX_DELAY)
        for account in list(running):
            if account not in items:
                stop(running.pop(account))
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
