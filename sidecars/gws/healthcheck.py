"""The container healthcheck of `gws-accounts`: every configured account answers `/health` on its own port.

An account nobody has called has no process: its port is the supervisor's, which answers the check itself (200) without starting anything, so the container is healthy with every account idle.
A running account answers with its own process's health.

Exit 0 when all do, 1 with the failing accounts named on stderr. The image's own check probes one port (`PORT`, default 8000), which is
nothing this container listens on.
"""

from __future__ import annotations

import json
import sys
import urllib.request


def main() -> int:
    config = json.load(open(sys.argv[1]))
    failed = []
    for account in config["accounts"]:
        url = f"http://127.0.0.1:{int(account['port'])}/health"
        try:
            with urllib.request.urlopen(url, timeout=5) as response:
                if response.status != 200:
                    failed.append(f"{account['name']}: {response.status}")
        except Exception as exc:  # noqa: BLE001 - any failure to answer is the verdict
            failed.append(f"{account['name']}: {exc}")
    if failed:
        print("; ".join(failed), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
