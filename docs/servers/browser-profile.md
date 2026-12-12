# A browser mount per Chrome profile

A voice that needs to be signed in somewhere (a client's tracker, a workspace admin page, a
LinkedIn account) gets its own browser mount: one more `servers:` entry on that voice, pointing
at one Chrome profile. The first mount, and everything the browser surface does, is
`docs/servers/browser.md`; this page is the rule for the second and every later one.

## Shape

The same as the first mount, and deliberately so: `chrome-devtools-mcp` fronted by
`browser-guard/mcp-shim.mjs`, and the only difference is `--browserUrl http://127.0.0.1:<port>`,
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

Copy the tenant's first `browser` mount and change the name, the port and `identity`.

## What it isolates, and what it shares

Two mounts are two separate stdio processes against two separate Chrome instances, so there is no
port collision and no shared session: the voice for `acme` never sees the owner's own browsing,
and neither sees the other's. What they DO share is `browser-guard/profile-policy.mjs`'s memory
floor and one-profile-at-a-time mutex (LOR-240/244): that module refuses a second profile
outright rather than queuing it when the box is short on room. It is a resource gate on
concurrent use, not a reason to withhold the tool, and it runs independently of which MCP server
asked, so nothing in the mount needs to know about it.

## Nothing denied

The full tool surface is the decision on a profile mount, for the same reason as on the first
one: the voice is the only caller and the profile is the identity it is allowed to act as. If a
profile should not be able to do something, the place to say so is the voice's own `deny` list,
not a thinner mount.

## Cost

A mount's cost is the tool count and budget tokens of the surface it exposes, recorded per server
in the tenant's `measurements.json`. A second mount of the identical binary has the identical
surface, so the number can be copied from the first mount's own measurement until the next
`sync-agents.mjs --record` dry run replaces it with a real one.

## Handing the screen to the person

A voice that hits a login wall, a 2FA code or a CAPTCHA in its own profile hands that profile's
screen to the person, through two tools of its own browser mount (`--handoff-tools`, LOR-832):
`docs/servers/handoff.md`.

## Several users

Each mount names its `owner` (an email) and the profile is that person's alone. The mounts
stay separate Chrome instances and processes, as above, but the host knows no person at the mount: who may call one is
the fork's check (`canReachServer`), and who may watch one in the panel is the panel service's
(`docs/servers/browser.md`, "Several users"). The profile name a request carries maps to its mount with
`mountOfProfile` (`src/services/browser-broker/profile-mount.mjs`), so every surface asks the same question.
