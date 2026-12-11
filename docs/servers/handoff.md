# A client voice's screen handoff

A client voice that reaches a login wall, a 2FA code or a CAPTCHA in its own browser profile hands
that profile's screen to the person (LOR-494). The handoff is a tool of the voice's own browser
mount, not a server of its own (LOR-832): add `--handoff-tools` to that mount's shim flags and the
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
`--` is an argument of the browser server. The tenant must also have a `dispatch` server
(`streamable-http`, `auth: header`), and the mount's profile (its `identity`, else the name rule:
`browser` is `main`, `browser-<x>` is `x`) must be a lowercase name of letters, digits and hyphens
(up to 32). `loadTenant` refuses the rest, and refuses a tenant that still declares the old
`handoff-<name>` server (`http://127.0.0.1:<dispatch port>/handoff/<profile>`): remove it and add
the flag to the browser mount (`docs/tenants.md`, "Handoff servers: migrating an
existing tenant").

## How the mount asks

The shim does not reimplement the handoff. The dispatch service serves `/handoff/<profile>` next to
`/mcp`, `/head` and `/worker/<identifier>`, with the profile fixed by the URL, and the shim is its
client (`packages/browser-guard/handoff-tools.mjs`). `render-librechat.mjs` gives the mount, in its
environment and never in its argv:

| Variable | Value | Why |
| --- | --- | --- |
| `BROWSER_HANDOFF_URL` | the origin of the `dispatch` server plus `/handoff/<the mount's profile>` | which profile, fixed by the head |
| `BROWSER_HANDOFF_KEY` | `${<the dispatch server's credential>}` | the bearer `dispatch` already uses: no credential is added |
| `ASSISTANT_IDENTITY_KEY` | `${ASSISTANT_IDENTITY_KEY}` | signs the person's identity for the dispatch service, as the approval hook does for the escalation service |
| `BROWSER_USER_ID`, `BROWSER_USER_EMAIL` | `{{LIBRECHAT_USER_ID}}`, `{{LIBRECHAT_USER_EMAIL}}` | the signed-in user the head starts this process for |

A server whose environment carries a per-user placeholder is user-scoped in the head (`docs/fork.md`,
"Why the transport patch is where it is"), so a mount with the flag runs one shim per person who
uses it, the one each person's own handoffs are made through. A mount without the flag is unchanged
and stays one shared process.

Everything that decides who may hand over which profile is the dispatch service's, unchanged: the
signed identity is checked against the tenant file, `browser.use` is required, the profile must be
one this person may use (`mayUseProfileNamed`), one handoff is open at a time on the box, the push
goes to the person's devices and `HUMAN_HAS_CONTROL` holds the profile while it is open. The shim
sends `request_handoff` only the `reason` and `page` it was given, and the conversation the call came
from; a `profile` or a person in the arguments goes nowhere.

## What it cannot do

No other profile (the owner's own, another client's), no `dispatch_issue`, no worker: the mount has
two extra tools and the URL of one profile. The `chat` voice gets `request_handoff` and
`end_handoff` from `dispatch` for any profile it may use and does not need the flag; with it its
mount would offer the same two names a second time.

## Where the rest is

The mechanics, the one-handoff-at-a-time ration and the link's lifetime are in
`docs/servers/dispatch.md` ("request_handoff", "end_handoff"). The voice's own instructions for
when to ask belong in the tenant's `prompts/surfaces.md`, in its browser section. The browser
mount the handoff acts on is `docs/servers/browser-profile.md`.
