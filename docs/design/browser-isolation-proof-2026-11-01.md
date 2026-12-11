# One person's browser, unreachable from another person's agents: a Docker-in-Docker proof, 2026-11-01 (LOR-777)

`deploy/install/browser-isolation-proof.sh` (under the box's Docker-in-Docker lock), a throwaway `docker:29-dind` (pinned as `packages/install/isolation-image.mjs` pins it), memory off: no Hindsight, no head,
no database. In it: the browser image built from this branch (`deploy/browser-container`, so the front with the bearer on the screen's WebSocket), the services image only as a place to run node
(`assistant-services:cut`, with this branch's `packages/harness-container` and `packages/harness` source files laid over it), two people's browsers (`alice`, `bob`) started by the real container harness
(`createBrowserProfiles(...).up`), a handoff holding bob's screen open, and three workers of alice made with a dispatched worker's confinement (`--cap-drop ALL`, `no-new-privileges`, `--read-only`,
uid 1000), one per network a worker could be on. Each was told bob's port and given, as the strongest thing a worker could hold, alice's own bearer and the master secret (a real run is given neither).
The dind and its containers were removed afterwards (`containers left in the dind after the run: none`).

```
ok   alice's bearer, bob's bearer and the master secret are three different values
ok   control: alice's own bearer drives alice's browser (POST /mcp tools/list answers 200)
ok   control: bob's own bearer drives bob's browser
ok   alice's bearer on bob's port is refused (401), though it is a valid bearer for alice
ok   bob's screen is open

worker on the agents' network (172.30.5.0/24, as in the compose file)
  -> the host's gateway address 172.30.5.1:19882 (bob's published port)       all 13 attempts: ECONNREFUSED
  -> bob's sidecar on the default bridge                                      all 13 attempts: timeout (bridges are kept apart)

worker on the default bridge  -> bob's sidecar front pipe      worker on the host's network -> 127.0.0.1:19882 (bob's published port)
  GET /health                                       200          200
  GET /json/version                                 401          401   (needs the bearer since the second run)
  GET /json/list                                    401          401   (needs the bearer since the second run)
  PUT /json/new (open a page)                       404          404
  GET /json/close/<id>                              404          404
  GET /devtools/browser/<id> (the CDP socket)       404          404
  POST /mcp: no bearer / alice's / the master       401 / 401 / 401    401 / 401 / 401
  POST /cdp (plant a cookie), alice's bearer        401          401
  POST /screen (open it), alice's bearer            401          401
  GET /websockify while the handoff holds the
    screen: no bearer / alice's bearer              401 / 401    401 / 401

bob's browser afterwards: open pages [], no cookie "planted", and bob's own bearer still drives it (POST /mcp 200).
PROOF OK
```

What it shows. A worker on the network workers are on (the compose file's `assistant-agents`) cannot open a connection to bob's front, by the host's address or by the sidecar's. A process that does reach the
front (a container on the default bridge, or on the host's network: both worse placed than a worker) can drive nothing: every door that changes the browser answers 401 to a bearer that is not bob's, alice's own
included, and 404 where the front serves nothing. The screen's WebSocket is the door this change closed: before it, `GET /websockify` took no bearer, and while a handoff held the screen open anything that reached the
port could type into bob's browser (`front.test.mjs` and `screen.test.mjs` hold the unit-level refusals; the escalation service now sends bob's own bearer when it bridges the person's screen, `screen-route.test.mjs`).

Second run, same day (the open reads, the broker and the sidecar's proxy port): `/json/version` and `/json/list` answer 401 to every caller without bob's bearer, from the default bridge and from the host's
network; only `/health` answers. **The proof's check that the sidecar's proxy port cuts a peer that is not bob's browser failed in the full run** (a container on the default bridge got `403` from `<sidecar>:3128`, so the proxy had
accepted the connection). It passes when run alone (`browser-isolation-proof.sh --only proxy`, same day): the sidecar ran the image just built (same image id), the connection was reset at accept time, and the
sidecar's log says `peer 172.17.0.3 refused: not the browser (172.18.0.3)`. The 403 of the full run was not reproduced and its cause is not known; the refusal is now logged, so a recurrence names the peer
and the address the sidecar took for the browser. The cut is also tested (`egress-proxy.test.mjs`) and was run by hand outside the harness (browser 200; a bridge container and the host cut).
The broker's key and identity checks are unit-tested (`profile-broker.test.mjs`), the broker is not part of this proof.

What it does not show, and what stays. Nothing it can drive is open to a process that reaches the port; `/health` says only that the browser is up. The proof gave the workers alice's bearer on purpose; a person's own bearer is the whole credential, which is why a tenant file that puts a browser's bearer in `containerHarness.workerEnv` no longer loads.
Not run here: `harness: local` (its door is `docs/servers/browser.md`, "A profile's debugging port is behind a door", measured on a real Chrome and covered by `packages/harness-local/cdp-gate.test.mjs`), the head, and a full compose install.
