"""The `telegram-mcp` container's healthcheck: every account that is signed in accepts a connection on its port.

An account that is not signed in has no listener and is not looked at (a fresh install, or a person who has not linked Telegram yet, is healthy). The port of a signed-in account is the supervisor's
(`accounts.py`), which accepts connections with the account's process not running, so a connection that sends nothing, as here, wakes nothing: the container is healthy with every account idle. One
whose listener is gone (the supervisor failed to bind it) makes the container unhealthy, which is what `doctor` and the installation's own check report; whether a person's process can be started is
seen by the real call the Connections page makes.
"""

import json
import socket
import sys
from pathlib import Path


def main() -> int:
    config = json.loads(Path(sys.argv[1]).read_text())
    data = Path(config.get("dataDir", "/app/data"))
    for entry in config["accounts"]:
        if not (data / entry["account"] / "telegram.session").is_file():
            continue
        try:
            socket.create_connection(("127.0.0.1", int(entry["port"])), 3).close()
        except OSError:
            print(f"{entry['account']} does not answer on port {entry['port']}", file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
