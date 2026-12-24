"""Account-pinning guard for workspace-mcp.

`accounts.py` starts every hosted Google account through this file instead of the bare
`main.py` of the Google Workspace MCP image. It is a wrapper around the image's own
package, not a patch to it: the image is mirrored (pinned by tag and digest, never forked),
and this file re-applies the guard to whatever copy of the package it finds before handing
control to the real entry point (`main.main()`).

Why it exists (measured 2026-09-15; closed 2026-09-16): a server that
holds the sign-in of one Google account still exposes the `user_google_email` parameter on
every tool, unrestricted by schema. The first live cross-account probe called one mount with
the address of another; since the first held no credential for that address it answered with
a fresh OAuth authorization URL, which, completed, would have minted a credential for the
other mailbox inside the wrong Google project. This guard makes the account each process runs
as a boundary the server enforces, not a rule the model has to remember.

Identity is read from the server's own state, never written down twice:
`auth.credential_store.get_credential_store().list_users()` lists the accounts this process
already holds a token for, the same store the tools read. A single-account process holds
exactly one. `GWS_GUARD_PINNED_EMAIL` pins an account before its first consent (the tenant's
`hosted.email`), or one whose store somehow holds more than one credential.

`GWS_GUARD_MOUNT_NAME` names the process in its own log lines and refusals (the tenant's
server name); `GWS_GUARD_SIBLING_ROOT` is the directory whose `<name>/credentials/*.json` are
the sibling accounts, so a refusal can say which server already holds the address.
"""

from __future__ import annotations

import logging
import os
import sys
from pathlib import Path
from urllib.parse import unquote

logger = logging.getLogger("gws-guard")

_CREDENTIAL_SUFFIX = ".json"
_NON_ACCOUNT_STEMS = {"oauth_states"}


def _normalize(email: str) -> str:
    return email.strip().lower()


def _pinned_email_override() -> "str | None":
    value = os.environ.get("GWS_GUARD_PINNED_EMAIL", "").strip()
    return _normalize(value) if value else None


def _detect_pinned_email() -> "str | None":
    """Return the single Google account this process's credential store holds.

    None when the store is empty and nothing pins it: no account has been authorized against
    this process yet, so there is nothing to pin against. Raises when the store holds more than
    one account, since a single-account process that somehow acquired a second credential is a
    configuration problem to fix, not something this guard should guess through.
    """
    override = _pinned_email_override()
    if override:
        return override

    from auth.credential_store import get_credential_store

    users = get_credential_store().list_users()
    if not users:
        return None
    if len(users) > 1:
        raise RuntimeError(
            "gws-guard: credential store holds %d accounts (%s); this process is supposed to "
            "be single-account. Delete the stray credential file or pin the account with "
            "`hosted.email` in the tenant file." % (len(users), ", ".join(sorted(users)))
        )
    return _normalize(users[0])


def _mount_owning(email: str, exclude: "str | None" = None) -> "str | None":
    """Return the name of the sibling account whose own store already holds `email`.

    `exclude` is this process's own mount: a file in its own store is not a sibling (a stray
    sign-in there must never make the refusal say "call <this server> instead").
    """
    root = os.environ.get("GWS_GUARD_SIBLING_ROOT", "")
    if not root or not os.path.isdir(root):
        return None
    target = _normalize(email)
    for path in Path(root).glob("*/credentials/*" + _CREDENTIAL_SUFFIX):
        stem = path.name[: -len(_CREDENTIAL_SUFFIX)]
        if stem in _NON_ACCOUNT_STEMS:
            continue
        if exclude and path.parent.parent.name == exclude:
            continue
        candidate = unquote(stem) if "%" in stem else stem
        if _normalize(candidate) == target:
            return path.parent.parent.name
    return None


def _pin_store(pinned: str, mount: str) -> None:
    """Make the credential store take the pinned account's sign-in and no other.

    The consent callback stores whatever Google hands over under the address Google reports.
    When a person signs in as another account than the pinned one, that refresh token would
    stay in this account's store; refusing the write here means it is never persisted.
    """
    import inspect

    from auth import credential_store

    cls = type(credential_store.get_credential_store())
    original = cls.store_credential

    def _refuse(user_email) -> bool:
        if _normalize(str(user_email)) == pinned:
            return False
        logger.warning("[%s] refused to store a sign-in for %r (pinned to %s)", mount, user_email, pinned)
        return True

    if inspect.iscoroutinefunction(original):

        async def guarded(self, user_email, *args, **kwargs):
            return False if _refuse(user_email) else await original(self, user_email, *args, **kwargs)
    else:

        def guarded(self, user_email, *args, **kwargs):
            return False if _refuse(user_email) else original(self, user_email, *args, **kwargs)

    cls.store_credential = guarded


def install_guard() -> None:
    mount = os.environ.get("GWS_GUARD_MOUNT_NAME", "this Workspace server")

    try:
        pinned = _detect_pinned_email()
    except RuntimeError as exc:
        print(str(exc), file=sys.stderr)
        raise SystemExit(1) from exc

    if not pinned:
        print(
            f"gws-guard: {mount} has no authorized Google account yet; "
            "account-pinning is inactive until the first consent completes.",
            file=sys.stderr,
        )
        return

    # Let callers omit user_google_email and have it default to the pinned account, and
    # soften the exposed schema to match: an existing workspace-mcp feature (core/server.py)
    # this file only turns on. Must be set before core.config is imported, which
    # "from main import main" below does transitively.
    os.environ.setdefault("USER_GOOGLE_EMAIL", pinned)

    import auth.service_decorator as service_decorator
    from fastmcp.exceptions import ToolError

    original_authenticate_service = service_decorator._authenticate_service

    async def _guarded_authenticate_service(
        use_oauth21,
        service_name,
        service_version,
        tool_name,
        user_google_email,
        resolved_scopes,
        mcp_session_id,
        authenticated_user,
    ):
        # Runs before every auth mode gets a chance to look up or mint credentials, so a
        # refusal here never reaches start_auth_flow: no authorization URL, no state written.
        # ToolError is FastMCP's own boundary-error type: it always reaches the caller as the
        # tool's error text, even when a server masks error details.
        if user_google_email and _normalize(user_google_email) != pinned:
            destination = _mount_owning(user_google_email, exclude=mount)
            if destination:
                detail = f"call {destination} instead, which already holds that account"
            else:
                detail = "no Workspace server of this installation is configured for that account"
            logger.warning(
                "[%s] refused user_google_email=%r for tool %s (pinned to %s)",
                mount,
                user_google_email,
                tool_name,
                pinned,
            )
            raise ToolError(
                f"{mount} is pinned to the Google account {pinned} and cannot "
                f"act as {user_google_email}; {detail}."
            )
        return await original_authenticate_service(
            use_oauth21,
            service_name,
            service_version,
            tool_name,
            user_google_email,
            resolved_scopes,
            mcp_session_id,
            authenticated_user,
        )

    service_decorator._authenticate_service = _guarded_authenticate_service
    _pin_store(pinned, mount)
    print(f"gws-guard: pinned {mount} to {pinned}", file=sys.stderr)


if __name__ == "__main__":
    install_guard()
    from main import main  # noqa: E402  (deliberately imported after the guard)
    import thumbnail  # noqa: E402  (the module beside this file: Vera's one tool of its own)

    thumbnail.register()
    main()
