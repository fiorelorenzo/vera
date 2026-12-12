"""The `telegram-mcp` container's healthcheck (LOR-937): every account that is signed in answers on its port.

An account that is not signed in has no process and is not looked at (a fresh install, or a person who has not linked Telegram yet, is healthy); one whose session exists and whose process
does not answer (the session was ended on the phone, the process keeps dying) makes the container unhealthy, which is what `doctor` and the installation's own check report.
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
