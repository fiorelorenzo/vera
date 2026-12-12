"""Ends one person's Telegram login for the Connections page (LOR-937): signs the session out at Telegram and deletes the account's directory of the volume.

Run by the Settings service inside the install's idle `telegram-login` container, as `python -u -c <this file>`, with `TELEGRAM_SESSION_NAME` naming the person's session
(`/app/data/<account>/telegram`) in its environment and the API id and hash it already has. It prints one JSON object and exits:

  {"event": "unlinked", "loggedOut": true|false}

`loggedOut` is false when Telegram could not be reached or the session was already ended: the directory is deleted either way, so the account is gone from this installation; the device
then stays in the person's own Telegram, under Settings, Devices, until they end it there. Nothing of the session is printed.
"""

import asyncio
import json
import logging
import os
import shutil

from telethon import TelegramClient

logging.disable(logging.CRITICAL)


async def main():
    session = os.environ["TELEGRAM_SESSION_NAME"]
    home = os.path.dirname(session)
    logged_out = False
    if os.path.exists(session + ".session"):
        client = TelegramClient(session, int(os.environ["TELEGRAM_API_ID"]), os.environ["TELEGRAM_API_HASH"], device_model=os.environ.get("TELEGRAM_DEVICE_MODEL") or "Assistant")
        try:
            await client.connect()
            if await client.is_user_authorized():
                logged_out = bool(await client.log_out())
        except Exception:
            logged_out = False
        finally:
            try:
                await client.disconnect()
            except Exception:
                pass
    # The directory is the account's alone; a path that is not one directory of the data volume is never removed.
    if os.path.basename(session) == "telegram" and os.path.dirname(home) == os.environ["TELEGRAM_DATA_DIR"].rstrip("/"):
        shutil.rmtree(home, ignore_errors=True)
    print(json.dumps({"event": "unlinked", "loggedOut": logged_out}), flush=True)


asyncio.run(main())
