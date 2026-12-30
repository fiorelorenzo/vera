# The browser container

A voice's Chrome, in a hardened container of its own. It is `src/browsers`, turned on by `features.browser` in
`tenant.yaml` with the `containerBrowser` block below; `for-tenant.mjs` builds one tenant's profiles, and a tenant with the feature off has none (every call answers `NotEnabled`).

Why it exists. A browser on the machine underneath would be signed in as a real identity on a
loopback CDP port that has no authentication and is shared with whatever else runs there. The
container gives a voice a browser that is its own: its own profile volume, its own
bearer, its own resource limits, and a reset that actually empties it. It is the only browser the product has.

## Shape

```
LibreChat (host network)
  -> mcp-shim.mjs                       the guard, unchanged: gate, broker ensure, retry
     -> mcp-http-client.mjs             stdio -> HTTP, bearer from the mount's env
        -> 127.0.0.1:<port>  POST /mcp  published by docker on loopback only, by the sidecar
           -> egress sidecar            inbound: TCP pipe to the browser; outbound: allowlisting proxy
              ==> internal network      docker --internal: no route to anything else
                 -> front.mjs           in the browser container: bearer check, one MCP child
                    -> chrome-devtools-mcp    stdio
                       -> Chrome        the container's own loopback, CDP never published
```

`chrome-devtools-mcp` 1.10.1 speaks stdio only, so `deploy/browser-container/front.mjs` is the
HTTP face the container publishes. It exposes `POST /mcp`, `POST /cdp` and `POST /screen` and the screen's `GET /websockify` upgrade (bearer required for all four; `/cdp` carries the cookie import's two
commands, the window fit's three and the two that close a Google sign-in's tabs, "Profiles made from Settings"; "The screen a person takes over") and three
one unauthenticated path, `GET /health` (200 once Chrome answers, nothing else in the body). `GET /json/version` and `GET /json/list` (the open pages' urls and titles, no websocket urls)
need the bearer too, and their callers send it: the shim from its mount's `BROWSER_TOKEN`, and the escalation service, the browser broker and the live reader from the bearer
they derive for the port (`authorizationForPort`). Raw CDP, `/json/new` and `/json/close` are not reachable from outside the container: a CDP socket is full control of the browser and has
no authentication of its own.

The guard shim, the broker and the escalation gate are the ones already documented in
`docs/develop/servers/browser.md`; this adds a transport under them and changes none of their logic.
Whether a mutating call's confirmation can reach the person's phone is the escalation service's
own substrate, per box, not this harness's (see `writeTools` in `docs/self-host/tenants.md` for a tenant
that needs a gate of its own).
The broker's idle sweep stops an instance after its idle period (`containerBrowser.idleMinutes`, 15 by default) like any other profile, unless a call waits for the owner's yes in the chat or a password is asked for or held on it (`docs/develop/servers/browser.md`, "Confirming a browser action in the chat"), and its
`up` is a `docker run`/`docker start` (a second or two).
Inside a running instance, the front stops its `chrome-devtools-mcp` child (about 137 MiB) after 10 idle minutes (`BROWSER_MCP_IDLE_MS`, 0 keeps it) and starts it again on the next call. The new child has no snapshot, so a call that names a uid is refused with a request to run `take_snapshot` first.

The broker closes tabs through the front's raw door (`/cdp-raw`) with the profile's bearer: the page cap
(`BROWSER_BROKER_PAGE_CAP`), the idle sweep's reaping and the tabs of a finished turn (`docs/develop/servers/browser.md`, "The tabs
of a turn").

## Where it runs

One container per profile, named `<prefix><tenant>--<voice>` (prefix `vera-browser-`), started and listed by the `browser-broker` service through `docker-guard` (`src/services/browser-broker/`), with the profile's loopback port from `containerBrowser.voices.<profile>.port`. The image (`deploy/browser-container/`) holds Chrome for Testing, `chrome-devtools-mcp`, a headless Chrome for the idle profile, an X display for the driven one and its screen handoff, and `front.mjs`. Code: `src/browsers/`. State: two named volumes per profile (profile and workspace), and the tenant's master secret from which each profile's bearer is derived. It is given only its own profile volume, a bearer, and an egress sidecar that decides where it can connect; it never sees another profile, a credential of the installation or the Docker socket.

## What the container is

`src/browsers/docker.mjs` builds one `docker run` per instance, named
`<prefix><tenant>--<voice>` (default prefix `vera-browser-`; `--` never occurs inside a tenant
or voice name, so two different pairs cannot name one container), with:

| Flag | What it closes |
| --- | --- |
| `--cap-drop ALL`, `no-new-privileges:true` | every Linux capability, and any gain of privilege |
| `--read-only`, `--tmpfs /tmp` | the image cannot change; only `/tmp` and the two volumes are writable |
| `--pids-limit 512`, `--memory 2g`, `--memory-swap` equal, `--shm-size 1g`, optional `--cpus` | a runaway page is that instance's problem; Chrome needs more than Docker's 64 MB `/dev/shm` |
| `--network <name>--net` (an `--internal` network the host has no address on), `--dns 192.0.2.1`, no `-p` | the browser's only network has no route out, nor to the host; it publishes nothing itself; see "Egress" |
| `-v <name>-profile:/data/profile`, `-v <name>-workspace:/data/workspace` | named volumes: the profile (cookies, logins) and the workspace (downloads, screenshots) |
| non-root user (uid 10001), `--init` | no root inside; zombies reaped |
| `--runtime runsc` (when `containerBrowser.runtime` names it) | optional gVisor between Chrome and the host kernel; a daemon-level install, so unset by default |

Chrome's own sandbox is off (`--no-sandbox`, `deploy/browser-container/entrypoint.mjs`): it needs
user namespaces, which a container with every capability dropped is refused. With the same flags Chrome aborts with `FATAL: No usable sandbox!`. The container is the
sandbox, which is why the table above is not optional. This is isolation against a compromised
renderer reaching the host or a sibling instance, not against a hostile tenant on a shared
kernel; `runsc` is the step up for that.

`image` must look like an image reference (no leading `-`, no whitespace) and every docker call puts
`--` before its positional arguments, so a value cannot be read as a docker option. The tenant id and
the sidecar's name length (a docker DNS name, at most 63 characters) are checked when the tenant
loads, not at the first `up`.

Every container, network and volume carries the label `com.vera.browser=true`. Stop, remove and
reset refuse anything without it, and `up` refuses to adopt a container with the right name
that this product did not make.

## Egress: default deny, at the network

`containerBrowser.voices.<name>.egress` lists the hosts that voice's browser may reach, and
nothing else is reachable (unless it says `public`, below). It is enforced by the network, not by a setting the browser could
ignore. OpenBot's egress control is a proxy variable and its own architecture doc admits that "a
process that ignores the proxy variables and opens a raw socket is not stopped by this".

```yaml
containerBrowser:
  voices:
    client:
      port: 9412
      egress:
        - app.example.com        # exact host, ports 80 and 443
        - "*.cdn.example.com"    # any subdomain, not the apex
        - api.example.com:8443   # exactly that port
```

How it works. Per instance three docker objects exist: an `--internal` network
(`<name>--net`), the browser container with that network as its only network, and an egress
sidecar (`<name>--egress`, the same image, `deploy/browser-container/egress-proxy.mjs`) that
is on the default bridge and on the internal network. The daemon gives an internal network no
route to anything outside it, so from inside the browser a raw socket (`bash /dev/tcp`, `node
net.connect`, a DNS lookup) to any outside address fails at the kernel with "Network is
unreachable", whatever the process ignores. Chrome is started with `--proxy-server` pointing at
the sidecar, whose HTTP proxy lets `CONNECT` and absolute-URI requests through only for allowlisted
hosts. The sidecar resolves the name itself and connects to the address it resolved, and refuses
any answer that is loopback, private, link-local (including the cloud metadata address), CGNAT or
multicast, even for a listed name, and refuses an address literal outright, forwards the allowlisted host as `Host` (never the one the client wrote), and also refuses the IPv6 forms that embed an IPv4 address (NAT64, 6to4, IPv4-compatible), so neither a
rebinding name nor `http://169.254.169.254/` gets through. An empty or absent list allows nothing.
The sidecar also carries the inbound path: the loopback port docker publishes is on the sidecar,
which pipes it to the browser's front, so the browser container publishes nothing.

Why this and not iptables/nftables rules in `DOCKER-USER`: those need root on the host, and a rule
set the product installs is state outside the repo that nobody audits. An internal network and a
container are created by the same unprivileged `docker` call (the installing user is in the `docker`
group, no sudo), and the daemon enforces the network for every container on it.

**The host is not on that network either.** An `--internal` network closes the way out and still puts the
host on its first address, so a program in the browser could reach whatever the host listens on beyond
loopback. The network is made with Docker's `isolated` gateway mode, which gives the host no address on
it; the loopback port is the sidecar's, which is also on the default bridge, so the broker reaches the
browser as before. The mode needs Docker 28: an older engine makes the plain network, which the
installer's preflight warns of. A network an older release or engine made is replaced on the profile's
next start, with its two containers and never a volume. `deploy/install/browser-isolation-proof.sh` tries
the host from inside a browser where no firewall would hide it.

### `egress: public`: any public site

A browser that has to go anywhere (a person's own signed-in profile, which reaches any site)
says so in the tenant file, by the word instead of a list:

```yaml
containerBrowser:
  voices:
    chat:
      port: 9412
      egress: public            # the explicit opt-in; absent or [], the browser reaches nothing
  created:
    egress: public              # the same word for the profiles made in Settings
```

Nothing else changes: the browser is still on the internal network, and the sidecar is still its only way out. The sidecar is started with `EGRESS_MODE=public` instead of
`EGRESS_ALLOW`, and then it does not ask a list; it judges the address a name resolves to, and only that:

- The name is resolved once, by the sidecar, for each connection (each `CONNECT` and each plain-http request). Every answer must be public; one private answer among public ones
  refuses the connection (a rebinding name looks like that). The sidecar connects to the address it checked, so nothing resolves between the verdict and the socket, and a name that
  turns private on the next connection is refused on the next connection. It prefers an IPv4 answer, since a default bridge has no IPv6 route.
- Refused after resolution: `0.0.0.0/8`, `10/8`, `100.64/10` (CGNAT, which is where a tailnet lives), `127/8`, `169.254/16` (link-local, with the cloud metadata address), `172.16/12`,
  `192.168/16`, `192.0.0/24`, `198.18/15`, `224/3` (multicast and reserved), the IPv6 loopback, unique-local, link-local and multicast ranges, and the IPv6 forms that embed an IPv4
  address; an IPv4-mapped IPv6 address is judged by the IPv4 inside it.
- Refused as well: every network the sidecar itself is attached to, read from its interfaces at start (the default bridge, the browser's internal network). On a default daemon those
  sit inside the private ranges above; a daemon or compose network given a public-looking range would otherwise put the host and the sibling containers inside reach.
- An address literal is judged like a name that resolves to it: `https://1.1.1.1/` is let through, `http://172.17.0.1/`, `http://100.64.0.1/`, `http://[::1]/` and a decimal or
  hex spelling of `127.0.0.1` (the resolver turns it into the address, which is then refused) are a 403 that says `non-public address`.
- Any port. The allowlist's 80-and-443 rule is for a list; a browser that goes anywhere meets sites on other ports, and Chrome refuses its own set of unsafe ones.

The same proxy in the same mode is what a sandbox run reaches the internet through (`src/services/sandbox-egress`, `docs/develop/servers/workspace.md`, "Network"): there it listens on a Unix socket for each person instead of on a network, refuses the installation's own names too (`refuse`), writes a line for each connection it lets through (`logAllow`) and can add a leased key to a request.

What `public` costs, plainly: the browser can send whatever it holds (a page it is signed in to, a file it was given) to any public host, so a page that talks the model into it is an
exfiltration path that a list would have narrowed. Use it where the browser is the person's own and was never narrower (a person's own signed-in profile), and
keep a list for a client voice. The value is `public` or a list, never both; any other word fails the tenant file when it loads, and a sidecar given another mode refuses to start.

What it does not do, plainly:

- A listed host is trusted with whatever it serves and with whatever the browser sends it: an
  allowlisted site that proxies or redirects elsewhere is still allowlisted, and a listed
  host that accepts uploads is an exfiltration path. The list is the voice's job description,
  keep it short.
- Traffic is tunnelled (`CONNECT`), not inspected: the proxy sees host and port, never the
  request. Port 443 on a listed host is all-or-nothing.
- The sidecar is on the default bridge, so it can reach whatever a bridge container can; the
  private-range refusal above is what keeps a listed name from being turned toward the host's
  own services.
- The rootful-daemon arrangement is the tested one. A rootless daemon's internal networks should work the
  same way (they are a daemon feature).
- The browser's own background requests (Chrome's update and account services) hit the proxy and
  are refused, and show in the sidecar's log as `deny host=...`.

`veractl browser reset` removes the sidecar and the network along with the container; the next
`up` rebuilds all three from the tenant file. Changing a voice's `egress` list replaces the
sidecar on the next `up` and recreates the browser behind it (Chrome keeps the proxy address it
resolved), volumes untouched.

## The credential

One master secret per tenant, a file under the tenant's credential root named by
`containerBrowser.secretFile` (root `<clients dir>/<tenant>/`). Each instance's bearer is
`HMAC-SHA256(master, "vera-browser:<tenant>:<voice>")`, hex. The pattern is OpenDots'
per-computer credential: OpenBot's supervisor hands the same token to every computer, so any
one of them (or anything that can read its environment) opens all the others, and OpenDots
patches that with exactly this derivation. Here a voice's bearer opens that voice's browser and
no other.

- `secretFile` is deliberately **not** a `credentials:` entry. `veractl render` copies every
  `credentials:` entry into the head container's `secrets.env`; a master that derives every
  voice's bearer must stay on the host. Minimum 24 characters, refused below that.
- The bearer reaches the container as an environment variable passed **by name** to
  `docker run` (never in argv, so never in `ps`) and reaches the voice's mount through a
  derived file: `veractl browser token --tenant <id>` writes
  `browser-<voice>.token` (0600) in the credential root and prints the path, never the value.
  Name it in `credentials:` and in the mount's `transport.env`.
- Rotating the master changes every derived bearer; the next `up` sees the credential digest
  differ and replaces the container (volumes kept), then re-run `veractl browser token`. The services that are given the master
  (escalation, the broker and the live reader) are replaced by the same `up`.

## tenant.yaml

```yaml
containerBrowser:
  secretFile: browser-master        # file under the credential root; NOT in credentials:
  image: vera-browser:158.0.8127.36-mcp1.10.1   # default; build below
  prefix: vera-browser-        # default; container/volume name prefix
  runtime: runsc                    # optional (gVisor); omit for the daemon default
  memory: 2g                        # default
  pidsLimit: 512                    # default
  cpus: 2                           # optional
  headed: [client]                  # optional: profiles whose Chrome stays headed when idle too ("Headed profiles")
  voices:
    client:                         # a voice of the tenant, or the profile a browser mount drives
      port: 9412                    # host loopback port, fixed: the mount names it
      egress:                       # default deny: only these hosts are reachable
        - app.example.com

credentials:
  BROWSER_CLIENT_TOKEN: browser-client.token   # written by `veractl browser token`

servers:
  - name: browser-client
    transport:
      kind: stdio
      command: node
      args:
        - /app/browser-guard/mcp-shim.mjs
        - "--"
        - node
        - /app/browser-guard/mcp-http-client.mjs
        - --browserUrl
        - http://127.0.0.1:9412
      env:
        BROWSER_TOKEN: BROWSER_CLIENT_TOKEN
    auth:
      kind: none
    chatMenu: false
    timeout: 120000
    identity: client
```

A key of `containerBrowser.voices` is the browser's profile name: the profile volume, the bearer, the screen handoff, the browser panel and
`list_browser_profiles` all use it. It is a voice's id, or the profile a browser mount of the tenant drives (its `identity`, or the `<profile>`
of a mount named `browser-<profile>`), so a person's own browser can be called `personal` while the voice that drives it is `chat`.
A name that is neither does not load. And a browser mount whose `--browserUrl` is one of these ports must drive that same profile, or the
tenant does not load, naming the mount, the port and both profiles: a mount whose `identity` names a different profile from the browser on its port
browses fine and then finds no profile when it hands the screen to a person.

Renaming a browser of an existing installation is a new browser: its volumes, containers and bearer are named after it, so the cookies stay in
the old name's volumes until they are copied. Stop the old browser, make the new profile volume and workspace volume with the harness's labels
(`com.vera.browser=true`, `com.vera.browser.tenant=<tenant>`, `com.vera.browser.profile=<new name>`), copy both volumes across,
write the new bearer (`veractl browser token --tenant <id> --voice <new name>`) and its `credentials:` line, then `veractl up`. The old
volumes are left for the operator to delete. `up` starts again every service that reads the `containerBrowser` block when it started (the browser broker and
its guard, the live browser reader, escalation, the Settings service and its guard) and no other: each carries a digest of that block and of its credential
copies as the label `com.vera.inputs`, so a changed block makes compose recreate exactly those, and no `docker restart` by hand is needed.

`features.browser` gives a tenant its browsers and nothing else: The
neutral prompt applies, never the corpus. A login wall on a container voice is solved by a person taking the screen ("The screen a person takes over", below).

The `browser-broker` service carries `VERA_TENANT` and resolves its profiles through `browserLifecycleFor(tenant)`, which drives the containers.

## The screen a person takes over

A person takes over the browser the agent is using, and gives the same one back: taking control and ending it change nothing on its pages, so an open dialog, a filled field, the scroll, the history and a page that cannot be opened twice are all still there.

That is why a driven profile is headed. `entrypoint.mjs` starts `chrome-headless-shell` (the same Chrome for Testing version as the image's Chrome, pinned with its own checksum, `CHROME_HEADLESS_SHELL_SHA256`
in the Dockerfile) on the profile's `--user-data-dir`, with its debugging port on the container's loopback. Idle that is about 66 MiB against 243 for a headed Chrome with Xtigervnc and openbox
(footprint study, section 2.4(d)), and it starts in 0.6 s instead of 2. `runtime.mjs` owns the browser process and changes its form only when no page is open:

- **To headed, on the first thing that drives it** (`use`): any request on `/mcp`, a socket or a `/json` request under `/cdp-raw` (closing or activating a tab excepted), or a handoff. Xtigervnc (1280x800, no password, the container's own loopback) and openbox start **while the shell is still closing**
  (`Browser.close`, which flushes the cookies; SIGTERM does not), then a headed Chrome starts on the same profile directory with a blank page, and the call goes on. The first call after a start waits for it, under a second when the host is not loaded.
- **Back to headless, once idle with nothing open**: after `BROWSER_REST_MS` (5 minutes) with no call, no socket and no open screen, if every tab is blank. A profile with a page open stays headed until the broker stops its container (`containerBrowser.idleMinutes`).
- The live panel's reader only looks: it sends `x-vera-watch` and neither makes a browser headed nor keeps it so. Reading or importing cookies (`/cdp`) works in either form and waits for a change to end.
- A headed browser always has a tab: when the last one is closed a blank one takes its place, where Chrome would end, and the container with it. Chrome does drop the session cookies when its last tab is closed.
- A change of form carries the session cookies (no expiry), which Chrome keeps only in memory: they are read before the browser closes and put back before any page is opened. Persistent cookies, storage and logins are the profile directory's. The MCP child is stopped with the browser, and the next call starts one that connects to the new browser.
- A change that fails is recovered to headless and the call that asked for it is answered with the reason (a handoff's is a 502); if that fails too, the container exits like it does when Chrome dies. `/health` stays 200 during a change.
- Every change logs one line, `runtime: window took <n> ms (...)` or `runtime: headless took <n> ms (...)` (`docker logs`).

`POST /screen {"action":"open"}` holds the browser as it is and puts one page in front: with a `url`, the tab that already shows it (the fragment does not count, `request_handoff` drops it), so what is on it is kept, and a new tab only when none does; without one, the tab that moved last
(created or changed address; attaching to a tab, a page's title settling and a background retitle do not count). `close` (and the deadline) cuts the sockets at once and lets go of the browser. A close that arrives while an open is still starting the screen wins: the open answers 409 and no screen opens.

- `status` says `mode` (`headless` or `headed`) beside `open` and `clients`, and counts a screen being started as open.
- The live page frame and the browser panel read the browser over CDP. A change of form shows to the reader as a short "not answering", after which it reconnects.
- `xrandr` needs the display: it answers 502 while the profile is headless, and the full-screen fit runs after the screen is open.

What leaves the container is the front's one published port, as before. Two things on it concern the screen, and the screen is shut until a handoff opens it
(`deploy/browser-container/screen.mjs`):

- `POST /screen` (bearer): `{"action":"open","url":"https://..."}` opens the screen (and, for an http(s) page, puts the tab that shows it in front, or a new one when none does), `close` shuts it and cuts every socket at once,
  `status` says whether it is open and how many are watching, and `xrandr` runs one of the six calls the full-screen fit makes (a listing, `--newmode`, `--addmode`,
  `--output --mode`, `--delmode`, `--rmmode`; anything else is a 403). A screen nobody closes shuts itself after an hour, always after the handoff's own deadline.
- `GET /websockify` (a WebSocket upgrade, the profile's bearer required: the screen is the whole browser, so anything that reached the port while a handoff held the screen could otherwise type into it): the display's RFB stream as binary WebSocket messages, the framing noVNC expects. Refused unless a handoff opened the
  screen, refused from the container's own loopback (that is where Chrome and anything a page makes it do live; the only legitimate peer is the egress sidecar, which
  connects from the internal network), and at most three at once.

On the host, `harness-container` implements the two interface methods and one lever beside them:

- `handoff({ profile, url })` opens the screen of a running profile and answers `http://127.0.0.1:<the profile's published port>/websockify`. The escalation service keeps
  only that port, and bridges the head to it (`screen-route.mjs`: the shared key, the person's
  signed identity, the record that must still be open, every socket cut within two seconds of the record closing), sending the profile's own bearer on the upstream request
  (`screenHeaders`, derived from the master secret it holds). No link is minted and no port is published beyond the
  one every container profile already has. A profile that is not running has no screen to hand over: starting it is the broker's (it alone is behind the Docker guard),
  so the escalation service asks the broker's `POST /ensure` first, as the browser shim does.
- `handoffEnd({ profile })` shuts the screen. A browser that is not running has none open and is not an error; a refusal leaves the handoff open for the reaper.
- `isPinned({ name })` asks `status`: a profile whose screen is open or watched is pinned, so the idle sweep does not stop the browser under a person, and a cookie import
  keeps off it.
- `screenDriver(name)` is what the full-screen fit uses (`src/services/escalation/screen-fit.mjs`): `xrandr` and a CDP session whose `send` carries the three window
  commands, both through the front with the profile's bearer. The fit's record on disk says `remote`, so a restart of the escalation service restores a container's display; a browser that has stopped answers like a display that is gone, and the record is dropped.

The escalation service does not hold the Docker socket for this: it holds the tenant's master secret (`containerBrowser.secretFile`, mounted
into it by the compose render) and derives the profile's bearer from it, like the broker and Settings do. No Docker request is new, so `docker-guard` is unchanged: the
container is run with the same flags as before (the display is in `/tmp`, which is already a tmpfs, and Xtigervnc needs no capability), and the guard's fixture still
accepts exactly that.

A handoff records the PID namespace it was written in beside its owner's PID. On a compose install the escalation service reaps handoffs from a
container of its own, where that PID means nothing, so it does not close a handoff for an owner it cannot see: such a handoff ends by its deadline, by "I'm done" or by the
person's close, never by a reaper that looked up a PID in the wrong namespace.

The cost is about 180 MiB more for each profile in use, for as long as it has a page open; a profile that is up with nothing open holds a headless shell and no X server. A
browser image too old to have a screen makes `handoff` say to rebuild it. No site sees the headless shell's fingerprint (a `HeadlessChrome` user agent), since no page is opened in one.

### Headed profiles

Every profile is headed while it is driven. `containerBrowser.headed` lists the profiles that stay headed when idle with nothing open too, which spares their next call the change of form, by profile name (a voice's, the profile a browser mount drives, or one made from Settings):

```yaml
containerBrowser:
  headed: [client, shop]
```

`docker.mjs` gives a listed profile's container `-e BROWSER_HEADED=1` (the docker guard allows that one value), and `entrypoint.mjs` passes it to the runtime as `alwaysHeaded`: the container starts Xtigervnc and openbox and then the headed Chrome on the profile's volume (`runtime.start`), and nothing takes them away. The idle form's saving is given up for that profile (about 180 MiB more while it runs; the 2 GiB `--memory` limit already covers a headed Chrome). The flag is part of the container's spec, so a profile whose entry changed is recreated on its next `up` and keeps its volumes: cookies, logins and the rest survive, and the setting survives a restart because it is in the tenant file, not in the container. The name is checked as every profile name is, listed once; whether it names a profile that exists is not (a made profile is not known to the tenant file).

Settings, Browsers shows, beside each profile, how many bot challenges it met in the last 7 days (the browser guard's detection, counted per profile by the escalation service; `docs/develop/servers/settings.md`, "A profile that keeps meeting challenges") and, for whoever holds `settings.write`, a checkbox that stages this list in the Settings bar (restart class `service`: only `browser-broker` restarts; the bar says so). The count says which profile meets walls often; the checkbox does not lower it, since a page is opened in a headed Chrome either way.

### Several screens at once

Each profile has a container, a display and a published port of its own, so several handoffs can be open together, one a profile. `node tools/proofs/handoff-screens-proof.mjs` proves it on real containers from the image on the box: three throwaway profiles are handed over one after another with a viewer on each asking for the whole picture five times a second, one is closed while the others keep streaming, and the fit and the idle pin are checked per profile. It removes what it made.

Measured on 2026-12-22, when only a profile with a screen open was headed (`docker stats`, the mean of six readings, blank pages, an 8-core host that was busy with other work, so CPU is indicative):

| State | Memory, three browsers | CPU, three browsers | Per profile |
|---|---|---|---|
| no screen | 274 MiB | 8% | 107 / 83 / 84 MiB |
| 1 screen | 638 MiB | 30% | 465 / 90 / 82 MiB |
| 2 screens | 978 MiB | 28% | 560 / 328 / 90 MiB |
| 3 screens | 1115 MiB | 32% | 459 / 296 / 360 MiB |
| one closed again | 940 MiB | 27% | 364 / 276 / 300 MiB |

A headed browser costs about 250 to 350 MiB with its screen watched. A profile that just went back to headless had not given all of it back a few seconds later (364 MiB against 107 before).

## Profiles made from Settings

The Browsers area of Settings works on these containers: a person makes a profile and imports a cookie export into it
(`docs/develop/servers/settings.md`, "Browser profiles and cookie import"). The profiles of the tenant file (`containerBrowser.voices`) are the operator's; one made
here is the person's, and it is the same kind of thing: a browser container, its egress sidecar and its internal network, a profile volume and a workspace volume,
its own bearer. Nothing about the confinement above is different.

```yaml
containerBrowser:
  created:                       # optional; absent, a made profile takes 9600 to 9699 and reaches nothing
    egress:
      - app.example.com          # the hosts every profile made in Settings may reach: the same grammar as a voice's
    portFrom: 9600               # the range its loopback port is taken from (a start alone is a range of 100)
    portTo: 9699
```

- **Where it is recorded.** In its profile volume, `<prefix><tenant>--<name>--profile`, and nowhere else. The volume carries `com.vera.browser.created=true`,
  `com.vera.browser.port=<port>` and `com.vera.browser.purpose=<one line>` beside the labels every object has. The broker, the Settings service and the
  operator's CLI are three processes that reach the same daemon, so they see the same profiles with no file between them to disagree. The broker's profile list
  trusts what the daemon said for three seconds, because it asks on every browser call; a profile another process made a moment ago is found when it is asked
  for by name. A volume counts only when it is exactly what `create` writes (this tenant's, named for the profile its label says, a port that is a port, never a
  voice's name); the rest of the machine's volumes are never read as profiles.
- **Removing one.** `remove` (Settings' Remove, `DELETE /v1/browsers/:name`) deletes the browser container and its egress sidecar (stopped by the removal), the network, the profile volume (cookies, logins, history) and the workspace volume, each only when it carries this product's owner label; a profile volume that is not a made profile's is left alone. A voice of the tenant file is refused (`not_removable`) and so is a profile a person holds the screen of (`profile_busy`). The Settings guard (`DOCKER_GUARD_MODE=settings`) allows a `DELETE` of a browser object under the tenant's prefix except for a voice's, so the one service that removes profiles cannot be pointed at the operator's.
- **A screen handoff on a made profile.** On the compose profile only the broker and Settings reach Docker, each through a guard: the escalation service does not, so it cannot read
  the volume labels itself. Where the daemon cannot be asked it asks the broker, which answers `GET /made` on the address
  `BROWSER_BROKER_URL` already names for `POST /ensure` (`{ "profiles": [{ "name", "port", "purpose" }] }`, read fresh from the labels; a daemon the broker cannot read is a
  502, never an empty list). A handoff, its end, the full-screen fit and the profile list then find a made profile as they find a voice's; a name nobody made is
  still refused by name, and when neither the daemon nor the broker can be asked the refusal says so. A process that reaches the daemon (Settings, the
  broker itself) never asks the broker. Who may use a made profile is in Settings' record of it (`<state>/settings/browser-profiles.json`), which on the compose profile the escalation, browser-broker and
  browser-live services read from the Settings directory mounted read-only at `/run/vera/settings` (`BROWSER_PROFILE_RECORDS_FILE`): the services' home is not the administrator's, so without
  the mount a made profile would be nobody's to use, and a handoff on it would read as not open.
- **`create`** makes the volume and starts nothing: an empty profile costs a volume until it is used. The name is Settings' (lowercase letters, digits and dashes,
  2 to 32, starting with a letter) and also one the product's docker names can be built from: no double dash (it is their separator), and short enough that the
  sidecar's name stays a DNS label (63 characters, counting the prefix and the tenant id). A name that is a voice's, or whose volume exists, is a conflict. The
  port is the first free one of the range, not a voice's and not another made profile's; a full range says so and names the two settings.
- **`importCookies`** takes the cookies Settings already parsed (`src/services/settings/cookies.mjs`) and refuses, before anything starts, a list the browser could
  not be given: not a list, more than 5000, a cookie that is not an object, an empty name, a control character, a domain that is not a host name, a path that does
  not start with `/`, flags that are not booleans, a `sameSite` outside `Strict`, `Lax`, `None`, an expiry that is not a time. The answer names the cookie's
  position and the field, never a name or a value. Chrome's own debugging port is not published, so the cookies go through the front's `POST /cdp` (below) with
  the profile's bearer, by the same code the local harness uses (`src/browsers/cookie-inject.mjs`: `Storage.setCookies`, the `SameSite` and `__Host-` rules,
  a refused batch retried cookie by cookie), and the store is read back: `landed` is what the browser holds. A profile that is down is started for the import
  and stopped after it. The stop closes Chrome through CDP, which is what writes the cookie store, so the cookies are on the volume when it returns and nothing
  is left running for the broker never to stop; one that is already up is not touched, and one whose screen a person holds is refused
  with `ProfileBusyError`.
- **`POST /cdp`** on the front (`deploy/browser-container/front.mjs`) needs the same bearer as `/mcp` and carries `Storage.setCookies` and `Storage.getCookies`, and
  the three window commands the full-screen fit makes (`Target.getTargets`, `Browser.getWindowForTarget`, `Browser.setWindowBounds`), and the two that close the tabs a
  Google sign-in left (`Target.closeTarget`, and `Target.createTarget` for the blank tab that keeps the browser's last window open), and nothing else (`readSession` asks
  `Storage.getCookies` and `Target.getTargets` every minute while a profile runs, to work out what it is signed in to: names, domains and expiry, never a value; `closePages` asks
  `Target.getTargets` and closes only the tabs whose address carries the ended sign-in's `state`, `src/browsers/page-close.mjs`, and starts nothing in a browser that is not running): any other
  method is a 403, so this is not a way to the rest of the protocol. Its body may be 4 MiB (a cookie export is larger than an MCP call).
  A browser image built before this change has no such path and answers 404: `importCookies` then says to rebuild the image (`docker build`, below) and import
  again. A rebuilt image replaces a running instance on the next `up` (the spec carries the image id), volumes kept.
- **Starting and using it.** The broker starts a made profile like a voice's, by name, and the idle sweep stops it after the tenant's idle period (`containerBrowser.idleMinutes`, 15 by default). For a voice to use it,
  the tenant needs a mount whose `--browserUrl` names its port (the `cdpUrl` Settings shows, `http://127.0.0.1:<port>`) and whose `BROWSER_TOKEN` names a credential file
  holding its bearer: `veractl browser token --tenant <id> --voice <profile>` writes `browser-<profile>.token`, then the `servers:` entry and the `credentials:` line
  are the ones in "tenant.yaml" above with the profile's port and token. Settings writes it too: giving a made profile its first voice (`PATCH /v1/browsers/:name` `voices`, `docs/develop/servers/settings.md`, "Browser profiles and cookie import") generates this `servers:` entry and its `credentials:` line (`CONN_BROWSER_<PROFILE>_TOKEN`, the bearer derived as `veractl browser token` does), and the last voice letting go takes them away. The tenant file's own mounts are the operator's.
- **Reset.** `veractl browser reset --tenant <id> --voice <profile>` removes the instance and empties the profile: the profile volume is deleted and made again with
  the same labels, so the profile is still there, signed out. Without `--voice`, reset and token cover the tenant file's voices only.
- **What reaches Docker.** The Settings service makes the volume and, for an import, starts the instance with the same code the broker runs, through `docker-guard-settings`
  (`docs/develop/architecture.md`, "What holds the Docker socket"), which judges those calls by the same browser policy as the broker's guard and refuses a container, volume or network of another tenant.
  The broker reaches Docker only through `docker-guard`, and for these profiles the guard allows two more things and nothing
  else: a volume list filtered by this harness's labels and this tenant (`GET /volumes?filters=` with `com.vera.browser=true` and
  `com.vera.browser.tenant=<id>`, and nothing else in the filter; a bare list of every volume on the machine is refused), and a profile volume carrying the
  made-profile labels, each checked where it is written (this tenant, the profile its name carries, a port inside the range and not a voice's, a purpose of one line,
  no label outside the harness's own). A sidecar may publish the front's port on any port of that range as well as on a voice's.
- **Egress.** One list for every made profile, the operator's (`created.egress`). A made profile that must reach a site needs the site there; empty, it reaches nothing,
  which is also what the cookie import needs, since it never leaves the container. Settings cannot change it: `containerBrowser` is the operator's.

What this does not do. It does not prove a site considers the profile signed in (the import claims the cookies are in the store, nothing more). It writes a mount only when a person gives the profile voices (above). Removing a profile is Settings' `remove` (`DELETE /v1/browsers/:name`, above); `reset` empties one and keeps it.

`--proxy-server` is given with `--proxy-bypass-list=<-loopback>` (`proxy-flags.mjs`): without it Chrome sends loopback addresses straight out whatever the proxy, so a page or a redirected fetch could reach the container's own loopback (the debugging port has no authentication). With it a loopback address goes to the proxy, which refuses it.

## The raw debugging door

`/cdp-raw` on the front's published port is Chrome's own DevTools surface for a person's own tools on their machines (the head's machine relay and the broker's `/raw/<profile>` reach it; nothing else is meant to):

- HTTP, proxied to Chrome's own loopback port: `GET /cdp-raw/json/version`, `GET /cdp-raw/json/list` and `/cdp-raw/json`, `PUT` (or `GET`) `/cdp-raw/json/new?<url>`, `GET /cdp-raw/json/close/<id>`, `GET /cdp-raw/json/activate/<id>`. Chrome's other endpoints (`/json/protocol`) and other verbs are refused.
- WebSocket: `/cdp-raw/devtools/browser/<id>` and `/cdp-raw/devtools/page/<id>`, piped both ways byte for byte once Chrome has answered the upgrade; no cap on a frame (a screenshot is large).
- Every path of it, the WebSocket upgrade included, needs the profile's bearer (`Authorization: Bearer <token>`, the one `/mcp` takes), compared in constant time. A refused request is answered before Chrome's port is asked anything.
- The addresses in Chrome's answers (`webSocketDebuggerUrl`, `devtoolsFrontendUrl`) are rewritten to the front's own base as the caller reached it: its `Host` header (and `wss` when a hop in front says `x-forwarded-proto: https`), then `/cdp-raw`. The bearer and the `Origin` header are not forwarded to Chrome.

The browser guard's file tools (`docs/develop/servers/browser.md`, "Saving a file from a profile into the person's workspace") use this door for one call at a time: they open `/cdp-raw/devtools/page/<id>` of a page of their own mount's profile with that mount's bearer, read a response or print the page, and close it.

It is full control of the browser, which is why it is held to the bearer and why the existing `POST /cdp` (the five commands of the cookie import and the window fit) stays as it is.

## Chrome's store of secrets

Chrome starts with `--password-store=basic` (`deploy/browser-container/entrypoint.mjs`): cookies and passwords imported from another profile were encrypted with the basic store (a fixed key, no keyring), and a Chrome that looks for a desktop keyring in a container finds none and cannot read them. The image's Chrome is Chrome for Testing 158.0.8127.36: a profile written by a newer Chrome cannot be opened by an older one.

## Isolation between people

One person's browser must not be reachable from another person's agents at the browser itself, not only through the app (`src/services/browser-broker/profile-access.mjs` decides what the head
shows; it cannot decide who opens a TCP connection to a port). What the container harness gives, and what was checked:

- **A bearer per profile, derived, never shared.** `HMAC-SHA256(master, "vera-browser:<tenant>:<profile>")`. A profile's front takes only its own: the other profile's bearer, another
  tenant's bearer for the same name and the master itself are all a 401 on `/mcp`, `/cdp`, `/screen` and the screen's `/websockify` upgrade (`front.test.mjs`, "a bearer derived for one
  profile opens none of another profile's doors"). The master is a file in the credential root: the three services that derive bearers (escalation, the browser broker and the
  live reader) each get their own read-only copy, the Settings service reads the whole root (it is the administrator's side), and no other container gets any of it: a sandbox run mounts its own folder and home only.
- **The front's doors.** Everything that can change the browser needs the bearer: `/mcp`, `/cdp`, `/screen`, and the screen's WebSocket, which are all bearer-checked (the screen is the
  whole browser: while a handoff held it open, anything that reached the port could otherwise type into it). Chrome's own debugging port is never published, and `/json/new`, `/json/close` and
  the CDP socket are not served at all. Only `/health` takes no bearer: a process that can open a TCP connection to the port learns that the browser is up and nothing else.
- **A neutral container cannot open the connection.** The front is published on `127.0.0.1:<port>` of the host by the egress sidecar, and another container runs on a bridge of its own (the proof's, 172.30.5.0/24):
  not the host's loopback, and not the default bridge the sidecars sit on (Docker keeps bridge networks apart).
- **The isolation proof** (`deploy/install/browser-isolation-proof.sh`) starts two people's browsers in a throwaway
  Docker-in-Docker, memory off, the second person's screen held open by a handoff, and three neutral containers of the first person (unprivileged, with nothing else of the product in them), on a bridge of their own, on
  the default bridge and on the host's network, given the second person's port, the first person's own bearer and the master secret. The first cannot connect to anything; the other two
  get a 404 for `/json/new`, `/json/close` and the CDP socket and a 401 for every call to `/mcp`, `/cdp`, `/screen` and `/websockify`; no page is opened in the second person's browser
  and no cookie planted.

What this does not do. A process that holds a person's own bearer is that person's, wherever it runs: the bearer is the whole credential, so no other container is given one. `/health` is open to anything that reaches the port. The browser broker's `/ensure`, `/state` and `/made` want the service key the head and the services share (`x-browser-gate-key`), and a
call that carries a signed identity is held to the profiles that person may use. The egress sidecar's proxy port cuts every peer that is not the browser container it serves. And all of it is a boundary against a process of another person's
agents, not against the host: whoever holds the Docker socket or the master secret holds every browser.

## Build and run

The build needs BuildKit, which names the architecture (`TARGETARCH`). The nightly's `browser-arm` lane builds the image on an arm64 host and reads a page in both of its browsers (`deploy/browser-container/image-proof.mjs`).

```
docker build -t vera-browser:158.0.8127.36-mcp1.10.1 deploy/browser-container
veractl browser token --tenant <id>
veractl render all --tenant <id> && veractl up --tenant <id>
```

Pinned: the base image by digest, Chrome by exact version plus the sha256 of the Chrome for
Testing archive of the build's architecture (amd64 and arm64, each archive with its own sha256; Google's apt repository keeps only the newest stable, so an apt pin expires),
`chrome-devtools-mcp` by `deploy/browser-container/package-lock.json` (`npm ci`, integrity-checked;
the package bundles its dependencies, so the locked tree is one tarball). To upgrade Chrome change
`CHROME_VERSION` and the four `CHROME_*SHA256*` arguments together (`deploy/pins/bump.mjs` does); to upgrade the MCP server edit `package.json`, run
`npm install --package-lock-only` in that directory and commit both; then change the default
`image` tag. The Debian runtime libraries Chrome needs float with the base image's
repository; they are the one thing not byte-pinned.

The first call after a stop starts the instance (network, sidecar, browser; about 2.4 s). `mcp-http-client.mjs` asks the broker to start
it when the connection is refused, because the handshake and the tool listing are not
`tools/call`s and reach it before the shim has asked.

## Reset

```
veractl browser reset --tenant <id> [--voice <name>]
```

Removes the voice's container, its egress sidecar and its network, and deletes its profile volume, so the next call starts a browser
with no cookies, no logins, no history. Without `--voice` it covers every browser of the tenant file; a profile made in Settings is named with `--voice` and keeps existing, empty
(its volume is made again with its labels, "Profiles made from Settings").
The workspace volume is kept (the line OpenBot's `reset` draws). An instance that never started
reports "was absent" instead of failing.

## What to check on a new build

- The image carries Chrome for Testing 158.0.8127.36 and `chrome-devtools-mcp` 1.10.1, with 30 tools listed through `/mcp`.
- `docker inspect` of a started instance shows `CapDrop=[ALL]`, `SecurityOpt=[no-new-privileges:true]`, `ReadonlyRootfs=true`, `PidsLimit=512`, `Memory=2147483648`, the port bound to `127.0.0.1:<port>` and user `browser`; `ss` shows the listener on `127.0.0.1` only.
- A cookie written with `document.cookie` survives a `stop` and `up` (the profile volume) and is gone after `veractl browser reset` and the next `up`.
- Egress, from inside a running instance whose list is `[example.com]`: `node net.connect` to `1.1.1.1:443` fails `ENETUNREACH`; a DNS lookup of example.com fails `EAI_AGAIN` while the sidecar's name resolves; a raw `CONNECT` to the sidecar returns `200 Connection Established` for example.com:443 and `403` for example.org:443, example.com:22 and an address literal; through MCP, `navigate_page` to `https://example.com` returns the page and to `https://example.org` fails `net::ERR_TUNNEL_CONNECTION_FAILED`.
- The entrypoint stops Chrome through CDP `Browser.close` and waits, because SIGTERM exits Chrome without flushing its cookie store and a login made seconds before a stop would be lost.

## Not here

Replacing a person's real signed-in profiles; removing a profile from Settings; a
seccomp profile that would let Chrome's own sandbox run; anything the allowlist cannot see inside a tunnel.

## Checking it

`veractl doctor` shows `service vera-browser-broker` and `service vera-docker-guard`. A profile's own state is `GET /health` on its published port (200 once Chrome answers) and the broker's `/state`. `veractl browser reset` empties a profile, and `veractl browser token` writes a mount's bearer.
