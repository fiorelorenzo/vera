"""The head's read of a Drive file's thumbnail: one tool of Vera's own beside the pinned server's, which has none (docs/develop/servers/gws.md).

The tool is for the head and never a model: its `_meta.ui.visibility` is `app`, which the head leaves out of every model's tool list.
It runs as the account of the call, through the same sign-in (and, for a hosted account, the same pin) as every tool of the server, so a
file that account cannot see is Google's own "not found". Google gives `thumbnailLink` to a caller who can see the file; the picture
behind it is read here, with that caller's token, so no Google address leaves this process.

`guard.py` adds it to each hosted account's process; the `gws` service of `compose.yml` runs this file in place of the image's `main.py`.
"""

from __future__ import annotations

import asyncio
import base64
import os
import re
import sys
from urllib.parse import urljoin, urlsplit

TOOL = "get_drive_file_thumbnail"
MAX_BYTES = 5 * 1024 * 1024
# The longest side asked of Google, in pixels: a card shows the picture as wide as itself on a phone's screen.
SIZE = 800
_HOSTS = (".googleusercontent.com", ".google.com")
_REDIRECTS = (301, 302, 303, 307, 308)
MAX_REDIRECTS = 3


def fetch(http, link: str) -> "bytes | None":
    """The bytes behind a `thumbnailLink`, read with the account's own token; only Google's `https` addresses are asked.

    Redirects are followed here and not by `http`, so that every address, not only the first, is held to that rule before a request
    (and the token with it) goes to it.
    """
    link = re.sub(r"=s\d+$", f"=s{SIZE}", link)
    http.follow_redirects = False
    for _ in range(MAX_REDIRECTS + 1):
        address = urlsplit(link)
        if address.scheme != "https" or not (address.hostname or "").endswith(_HOSTS):
            return None
        response, content = http.request(link, "GET")
        if response.status not in _REDIRECTS:
            return content if response.status == 200 and 0 < len(content) <= MAX_BYTES else None
        location = response.get("location")
        if not location:
            return None
        link = urljoin(link, location)
    return None


def register() -> None:
    """Add the tool to the server. Imported here: the package is the image's, and reads its configuration when it is imported."""
    from mcp.types import ToolAnnotations

    from auth.service_decorator import require_google_service
    from core.server import server
    from core.utils import handle_http_errors
    from gdrive.drive_helpers import resolve_drive_item

    @server.tool(
        title="Get Drive File Thumbnail",
        annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=True),
        meta={"ui": {"visibility": ["app"]}},
    )
    @handle_http_errors(TOOL, is_read_only=True, service_type="drive")
    @require_google_service("drive", "drive_read")
    async def get_drive_file_thumbnail(service, user_google_email: str, file_id: str) -> str:
        """
        The thumbnail Google keeps of a Drive file, for a preview drawn by the application.

        Args:
            user_google_email: The user's Google email address.
            file_id: Drive file ID.

        Returns:
            str: `Thumbnail: <base64 of the picture>`, or `No thumbnail`.
        """
        _, file = await resolve_drive_item(service, file_id, extra_fields="thumbnailLink")
        link = file.get("thumbnailLink")
        content = await asyncio.to_thread(fetch, service._http, link) if link else None
        return f"Thumbnail: {base64.b64encode(content).decode('ascii')}" if content else "No thumbnail"


if __name__ == "__main__":
    from main import main

    # What the image's own command does with these two before it runs `main.py`.
    if os.environ.get("TOOL_TIER"):
        sys.argv += ["--tool-tier", os.environ["TOOL_TIER"]]
    if os.environ.get("TOOLS"):
        sys.argv += ["--tools", *os.environ["TOOLS"].split()]
    register()
    main()
