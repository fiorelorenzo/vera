# A browser mount per Chrome profile

A voice that needs to be signed in somewhere (a client's tracker, a workspace admin page, a
LinkedIn account) gets its own browser mount: one more `servers:` entry on that voice, pointing
at one Chrome profile. The first mount, and everything the browser surface does, is
`docs/develop/servers/browser.md`; this page is the rule for the second and every later one.

## Shape

The same as the first mount, and deliberately so: `chrome-devtools-mcp` fronted by
`guard/mcp-shim.mjs`, and the only difference is `--browserUrl http://127.0.0.1:<port>`,
the port of the Chrome profile that voice owns, the one `containerBrowser.voices.<voice>.port` names in the tenant file.

```yaml
servers:
  - name: browser-studio
    transport:
      kind: stdio
      command: node
      args:
        - /app/browser-guard/mcp-shim.mjs
        - "--"
        - node
        - /app/data/mcp/node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js
        - --browserUrl
        - http://127.0.0.1:9394
        - --no-usage-statistics
    auth:
      kind: none
    chatMenu: false
    timeout: 120000
    identity: studio
```

Copy the tenant's first `browser` mount and change the name, the port and `identity`. A client voice also needs its own credential for the browser bearer when the mount fronts a container (`docs/develop/servers/browser-container.md`, "tenant.yaml").

## What it isolates, and what it shares

Two mounts are two separate stdio processes against two separate Chrome instances, so there is no port collision and no shared session: the voice for one client never sees another person's browsing, and neither sees the other's. What they share is the browser broker's policy (`src/services/browser-broker/profile-broker.mjs`): profiles are off by default and started on demand, a start waits when the box is short on memory, and a profile nobody has used for a while is stopped. It runs independently of which MCP server asked, so nothing in the mount needs to know about it.

## Nothing denied

The full tool surface is the decision on a profile mount, for the same reason as on the first
one: the voice is the only caller and the profile is the identity it is allowed to act as. If a
profile should not be able to do something, the place to say so is the voice's own `deny` list,
not a thinner mount.

## Cost

A mount's cost is the tool count and budget tokens of the surface it exposes, recorded per server
in the tenant's `measurements.json`. A second mount of the identical binary has the identical
surface, so the number can be copied from the first mount's own measurement until the next
`veractl sync --record` replaces it with a real one.

## Handing the screen to the person

A voice that hits a login wall, a 2FA code or a CAPTCHA in its own profile hands that profile's
screen to the person, through two tools of its own browser mount (`--handoff-tools`):
`docs/develop/servers/handoff.md`.

## Several users

Each mount names its `owner` (an email) and the profile is that person's alone. The mounts
stay separate Chrome instances and processes, as above, but the host knows no person at the mount: who may call one is
the fork's check (`canReachServer`), and who may watch one in the panel is the panel service's
(`docs/develop/servers/browser.md`, "Several users"). The profile name a request carries maps to its mount with
`mountOfProfile` (`src/services/browser-broker/profile-mount.mjs`), so every surface asks the same question.

## Checking it

`veractl doctor` shows one `server <mount name>` row per mount (a `none`-auth stdio server is reported `skipped`, since the host cannot call it) and the browser services' rows (`docs/develop/servers/browser.md`, "Checking it"). The proof a mount works is its profile's tools appearing in `veractl sync` output for the voice and a `take_snapshot` call from that voice.
