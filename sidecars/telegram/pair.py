"""Signs one person's Telegram account in for the Connections page (LOR-782, LOR-937).

Run by the Settings service inside the install's idle `telegram-login` container (the telegram-mcp image, the `telegram-data` volume), as
`python -u -c <this file>`, with its stdin and stdout as the whole interface: one JSON object per line each way, nothing on argv, nothing on disk but the
session.

  in   {"cmd": "phone",    "value": "+393331234567"}
       {"cmd": "code",     "value": "12345"}
       {"cmd": "password", "value": "..."}            (only after {"event": "password"})
  out  {"event": "ready"}
       {"event": "code", "via": "app"|"sms"|"call"|"other", "resent": bool}
       {"event": "password"}
       {"event": "error", "code": "bad_phone"|"bad_code"|"bad_password"|"code_expired"|"bad_key"|"wait"|"wrong_account"|"failed", "wait": seconds}
       {"event": "signed-in", "username": str|null, "name": str|null, "chats": int}

What it never does: print, log or keep a phone number, a code or a password, or put one anywhere but Telegram's own request. Telethon's logging is off, a
traceback is not printed (the failure is a `failed` event with no text), and stdout carries only the events above.

The login is made under a session name of its own (`<session>.pairing`) and moved over the real one only once Telegram has accepted it, so a login that is
abandoned, refused or for the wrong account leaves the session a process is running on untouched. The session is the person's own: TELEGRAM_SESSION_NAME is
`<data>/<account>/telegram`, a directory this makes when the account has none yet, and `linked.json` beside it is what the supervisor (`accounts.py`) watches to start the account's
process on the new session. The rest of the environment is the one telegram-mcp has (TELEGRAM_API_ID, TELEGRAM_API_HASH, TELEGRAM_DEVICE_MODEL, optionally TELEGRAM_EXPECTED_USERNAME).
"""

import asyncio
import json
import logging
import os
import sys
import time

from telethon import TelegramClient, errors

logging.disable(logging.CRITICAL)

CHATS_CAP = 500


def emit(**event):
    sys.stdout.write(json.dumps(event) + "\n")
    sys.stdout.flush()


async def command(loop, name):
    """The next command from stdin that is `name`; None when stdin closes (the Settings service cancelled or went away)."""
    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if not line:
            return None
        try:
            message = json.loads(line)
        except ValueError:
            continue
        if isinstance(message, dict) and message.get("cmd") == name and isinstance(message.get("value"), str):
            return message["value"]


def via(sent):
    kind = type(getattr(sent, "type", None)).__name__
    if kind in ("SentCodeTypeApp",):
        return "app"
    if kind in ("SentCodeTypeSms", "SentCodeTypeSmsWord", "SentCodeTypeSmsPhrase"):
        return "sms"
    if kind in ("SentCodeTypeCall", "SentCodeTypeFlashCall", "SentCodeTypeMissedCall"):
        return "call"
    return "other"


def username_of(me):
    name = (getattr(me, "username", None) or "").lower().lstrip("@")
    names = {name} if name else set()
    for entry in getattr(me, "usernames", None) or []:
        if getattr(entry, "active", False) and getattr(entry, "username", None):
            names.add(entry.username.lower())
    return names


async def main():
    api_id = int(os.environ["TELEGRAM_API_ID"])
    api_hash = os.environ["TELEGRAM_API_HASH"]
    session = os.environ["TELEGRAM_SESSION_NAME"]
    working = session + ".pairing"
    os.makedirs(os.path.dirname(session), mode=0o700, exist_ok=True)
    expected = (os.environ.get("TELEGRAM_EXPECTED_USERNAME") or "").lower().lstrip("@")
    loop = asyncio.get_running_loop()
    client = TelegramClient(working, api_id, api_hash, device_model=os.environ.get("TELEGRAM_DEVICE_MODEL") or "Assistant")

    def clean():
        for suffix in (".session", ".session-journal"):
            try:
                os.remove(working + suffix)
            except OSError:
                pass

    done = False
    try:
        await client.connect()
        emit(event="ready")
        phone = None
        sent = None
        while True:
            if phone is None:
                phone = await command(loop, "phone")
                if phone is None:
                    return
                try:
                    sent = await client.send_code_request(phone)
                except errors.PhoneNumberInvalidError:
                    emit(event="error", code="bad_phone")
                    phone = None
                    continue
                except (errors.ApiIdInvalidError, errors.ApiIdPublishedFloodError):
                    emit(event="error", code="bad_key")
                    return
                except errors.FloodWaitError as flood:
                    emit(event="error", code="wait", wait=int(getattr(flood, "seconds", 0) or 0))
                    return
                emit(event="code", via=via(sent), resent=False)
            code = await command(loop, "code")
            if code is None:
                return
            try:
                await client.sign_in(phone, code, phone_code_hash=sent.phone_code_hash)
                break
            except errors.SessionPasswordNeededError:
                emit(event="password")
                while True:
                    password = await command(loop, "password")
                    if password is None:
                        return
                    try:
                        await client.sign_in(password=password)
                        break
                    except errors.PasswordHashInvalidError:
                        emit(event="error", code="bad_password")
                    except errors.FloodWaitError as flood:
                        emit(event="error", code="wait", wait=int(getattr(flood, "seconds", 0) or 0))
                        return
                break
            except errors.PhoneCodeInvalidError:
                emit(event="error", code="bad_code")
            except (errors.PhoneCodeExpiredError, errors.PhoneCodeEmptyError):
                emit(event="error", code="code_expired")
                try:
                    sent = await client.send_code_request(phone)
                except errors.FloodWaitError as flood:
                    emit(event="error", code="wait", wait=int(getattr(flood, "seconds", 0) or 0))
                    return
                emit(event="code", via=via(sent), resent=True)
            except errors.FloodWaitError as flood:
                emit(event="error", code="wait", wait=int(getattr(flood, "seconds", 0) or 0))
                return

        me = await client.get_me()
        if expected and expected not in username_of(me):
            await client.log_out()
            emit(event="error", code="wrong_account")
            return
        count = 0
        async for _ in client.iter_dialogs(limit=CHATS_CAP):
            count += 1
        full = " ".join(part for part in (getattr(me, "first_name", None), getattr(me, "last_name", None)) if part) or None
        await client.disconnect()
        # The real session is replaced only now; the server holds the old file open and reads the new one when it is restarted.
        os.replace(working + ".session", session + ".session")
        marker = os.path.join(os.path.dirname(session), "linked.json")
        with open(marker + ".tmp", "w") as handle:
            json.dump({"at": int(time.time()), "username": getattr(me, "username", None)}, handle)
        os.replace(marker + ".tmp", marker)
        done = True
        emit(event="signed-in", username=getattr(me, "username", None), name=full, chats=count)
    except Exception:
        emit(event="error", code="failed")
    finally:
        try:
            await client.disconnect()
        except Exception:
            pass
        if not done:
            clean()


asyncio.run(main())
