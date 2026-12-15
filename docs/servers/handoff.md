# A voice's screen handoff

A voice that reaches a login wall, a 2FA code or a CAPTCHA in its own browser profile hands
that profile's screen to the person. The handoff is a tool of the voice's own browser
mount, not a server of its own: add `--handoff-tools` to that mount's shim flags and the
mount offers two tools, about 1,300 budget tokens, both worth making eager on that voice:

- `request_handoff({ reason, page? })`, with no `profile` argument: the profile is the mount's own
  and nothing the model passes names another. It hands that Chrome profile's screen to the person
  and returns `{ granted, deadline }`.
- `end_handoff`, which closes it when the person writes in chat that they are done.

## Shape

```yaml
servers:
  - name: browser-studio
    transport:
      kind: stdio
      command: node
      args:
        - /app/browser-guard/mcp-shim.mjs
        - --handoff-tools      # this mount hands its own profile's screen over
        - "--"
        - node
        # ...
    identity: studio           # the profile the mount drives, and so the one handed over
    owner: sam@example.com
```

The flag sits before the `--`, among the shim's own switches (`--secret-tools`, `--page-frames`),
and is a switch of no other kind: no `tenant.yaml` key beyond the args. The same word after the
`--` is an argument of the browser server. The tenant must have `features.escalation` (the escalation
service serves the handoff), and the mount's profile (its `identity`, else the name rule:
`browser` is `main`, `browser-<x>` is `x`) must be a lowercase name of letters, digits and hyphens
(up to 32). `loadTenant` refuses the rest.

## How the mount asks

The shim does not reimplement the handoff. The escalation service serves `/handoff/<profile>` next to
`/mcp` (the tools a voice mounts whole) and its `/head/...` routes, with the profile fixed by the URL, and the shim is its
client (`guard/handoff-tools.mjs`). `render-librechat.mjs` gives the mount, in its
environment and never in its argv:

| Variable | Value | Why |
| --- | --- | --- |
| `BROWSER_HANDOFF_URL` | the escalation service's origin plus `/handoff/<the mount's profile>` | which profile, fixed by the head |
| `BROWSER_GATE_KEY` | `${BROWSER_GATE_KEY}` | the head's key, which the mount already carries: the bearer the escalation service takes. No credential is added, and no `dispatch` server is needed |
| `VERA_IDENTITY_KEY` | `${VERA_IDENTITY_KEY}` | signs the person's identity for the escalation service (audience `escalation`), as the approval hook does |
| `BROWSER_USER_ID`, `BROWSER_USER_EMAIL` | `{{LIBRECHAT_USER_ID}}`, `{{LIBRECHAT_USER_EMAIL}}` | the signed-in user the head starts this process for |

A server whose environment carries a per-user placeholder is user-scoped in the head (`docs/head/users-and-roles.md`,
"Several users: identity on MCP calls, roles and the hook context"), so a mount with the flag runs one shim per person who
uses it, the one each person's own handoffs are made through. A mount without the flag is unchanged
and stays one shared process.

Everything that decides who may hand over which profile is the escalation service's (`src/services/escalation/handoff-mcp.mjs`, `handoff-tools.mjs`): the
signed identity is checked against the tenant file, `browser.use` is required, the profile must be
one this person may use (`mayUseProfileNamed`), one handoff is open at a time on the box, the push
goes to the person's devices and `HUMAN_HAS_CONTROL` holds the profile while it is open. The shim
sends `request_handoff` only the `reason` and `page` it was given, and the conversation the call came
from; a `profile` or a person in the arguments goes nowhere.

## What it cannot do

No other profile (the owner's own, another client's), no `dispatch_issue`, no worker: the mount has
two extra tools and the URL of one profile. The `chat` voice gets `request_handoff`, `end_handoff` and
`list_browser_profiles` from the `escalation` server (`servers[]`: `streamable-http`, `auth: { kind: none }`, URL `http://127.0.0.1:8321/mcp`; the renderer gives it the head's key and the signed identity) for any profile it may use and does not need the flag; with it its
mount would offer the same two names a second time.

**Moved from `dispatch`.** These three tools used to come from the `dispatch` server. Until the dispatch service is removed (LOR-1257) it still answers them on `/mcp`, `/handoff/<profile>` and `/head` for a tenant file rendered before the move. When a tenant declares an `escalation` server, `src/tenant/handoff-alias.mjs` reads the old names as the new server's, for one release: a voice that mounts `dispatch` mounts `escalation` too, `<tool>_mcp_dispatch` in `eager` becomes `<tool>_mcp_escalation`, a moved tool a voice denied or left out of its `keep` on `dispatch` is denied or left out on `escalation`, and the dispatch copies are denied so a voice is never offered a tool twice. The key rename in the file itself (the change that removes the alias) is the M6 normaliser's.

## Where the rest is

The mechanics, the one-handoff-at-a-time ration and the link's lifetime are in
`docs/servers/dispatch.md` ("request_handoff", "end_handoff"). The voice's own instructions for
when to ask belong in the tenant's `prompts/surfaces.md`, in its browser section. The browser
mount the handoff acts on is `docs/servers/browser-profile.md`.

## Checking it

`veractl doctor` shows the `handoffs` row (`src/cli/lib/doctor-handoffs.mjs`): the open handoffs from the escalation service's `/health`; one past its deadline fails, and so does a failed gate-control check or a gate that is not listening. `loadTenant` refuses a mount with the flag when the tenant has `features.escalation` off or the mount's profile name is not a lowercase name of letters, digits and hyphens (up to 32).

