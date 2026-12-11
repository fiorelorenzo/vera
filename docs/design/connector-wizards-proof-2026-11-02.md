# Connector wizards proof: a Docker-in-Docker server, 2026-11-02 (LOR-772, LOR-773, LOR-785)

The proof ran in a throwaway `docker:dind` container (no bind mount, memory off: no Hindsight, no browser harness), under the box's Docker-in-Docker lock:
`deploy/install/connector-proof.sh --head-image assistant-librechat:src-eb982b0996d5`. The product images were built from this branch (`docker build --target services`, and the head's base image from
`apps/librechat` with `deploy/fork/base-image.mjs`) and streamed in. `install.sh` was run on the compose profile (`harness: container`), trimmed to the dispatch and Settings services, with four people who
each hold one way to add a connector. The excerpts are from the last complete run, all seven sections PASS, and the dind with its images and networks was removed at the end. Nothing of the box's own installation
was started, stopped or read. Earlier runs of the same proof found the defects listed at the end.

## What was proven, and how

| Claim | Where |
| --- | --- |
| a person holding only `connectors.add_custom` is refused the catalog and the test of a catalog entry; one holding only `connectors.add_supported` is refused the probe, the test of an address and an addition by address, and nothing is saved | i |
| the probe reads what an address wants: sign-in with dynamic registration (`oauth_dcr`, tools not listable), a key (`key`, then `bad_key` for a wrong one, then the tools and a proposal) | ii |
| the public-address guard stays: a name that resolves to a private address, a private literal and `http://` are refused, and the stand-in that listens on the private address saw no request | ii |
| an OAuth MCP server with dynamic registration is added by its address (a change the way the custom wizard builds it), the head restarts, and the person signs in through the head's own sign-in; the stand-in's strict side (PKCE S256, the head's redirect address, the registered client) refused nothing | iii |
| the head's check route lists the person's tools and records the check; before the classification no tool runs freely; `classify` sets the tools that run freely once, only for the person who added it | iv |
| the write tools ask: the rendered `toolApproval` and the head's own policy function on it say `ask` for `create_note` and `delete_note` and `allow` for the two reads; the check route refuses each write with 400 before any connection is made; the stand-in saw no call to a write tool over the whole run | v |
| a catalog connector with a key: the test of the entry refuses a missing and a wrong key and accepts the right one; a person without `credentials.write` is refused (a key is a credential); one with it adds it; the change is recognised as the catalog's (`catalog.match`), the card says "Added", and the head's check route reaches it as the person and makes the entry's one read call | vi |
| a catalog connector that needs no key is what `connectors.add_supported` alone adds | vi |
| an address added with `add_supported` only, a catalog entry with `add_custom` only, an edit of an existing connector by any of the adders, and removing one, are all refused naming the capability | vii |
| the key is in no `docker inspect` argument, container log, audit entry, history commit or answer of a route, and the vault's file is sealed; the places it is by design are named | 6 |

## 0. What is the product and what is a double

The product: the services image and the head's image built from this checkout, `install.sh`, the Settings service and its routes (the catalog, the probe, the test, the proposal, `classify`, the check
recording), the head's own sign-in for an MCP server and its new check route (`POST /api/tenant/connectors/:server/check`), the render and the agent sync, the tenant's git history and the audit trail. Every
step goes through a door a person uses: the Settings HTTP API with the bearer the head holds and a signed identity, and the head's routes with a session of that person.

The doubles, all in `packages/install/connector-proof/` and `packages/install/connector-proof.mjs`:

- **A stand-in MCP server** (`stub-mcp.mjs`, plain Node, HTTPS on 443, tested in `stub-mcp.test.mjs` against a real client). One site is an OAuth-protected MCP server per the MCP authorization specification
  (`initialize`, `tools/list`, `tools/call`, `/.well-known/oauth-protected-resource`, authorization server metadata with a registration endpoint, dynamic client registration, authorize with PKCE S256, token and refresh), strict
  about the redirect address, PKCE and the registered client; it has two reads (`list_notes`, `get_note`, with `readOnlyHint`) and two writes (`create_note`, and `delete_note` with no annotation). Another site
  answers as the host of the catalog's first key entry (`api.githubcopilot.com/mcp/`) and judges a bearer key made by the run. A third answers as the first OAuth entry's host (`mcp.linear.app`). Each request is logged with its
  credential class (`none`, `wrong`, `ok`), never a token or a key.
- **Public-looking addresses on the dind's loopback.** The connector guard refuses a private address, so the stand-in listens on `34.120.5.50` (added to `lo`) and, to show the guard, on `10.77.5.50`; the names are in the dind's
  hosts file, and the services and the head run on the host network, so they reach both. `isPublicAddress` is asked before the proof relies on either.
- **A throwaway CA** made by each run, trusted by an extra layer on the services image and on the head image (`NODE_EXTRA_CA_CERTS`). A real vendor needs none.
- **No model.** No agent turn is driven (see "What was not proven").

## 1. The doors (i)

```
owner: settings.read, settings.write, credentials.write, users.manage, connectors.add_supported, connectors.add_custom, browsers.add
custom: settings.read, connectors.add_custom
supported: settings.read, connectors.add_supported
keyholder: settings.read, credentials.write, connectors.add_supported
custom:    GET /v1/connectors/catalog -> 403 this account does not hold connectors.add_supported
custom:    POST /v1/connectors/test {catalog: github} -> 403 this account does not hold connectors.add_supported
supported: GET /v1/connectors/catalog -> 200, 13 entries: linear (oauth), notion (oauth), slack (app), atlassian (oauth), github (key), stripe (oauth), sentry (oauth), asana (app), supabase (oauth), neon (oauth), clickup (oauth), monday (key), context7 (oauth)
supported: POST /v1/connectors/discover -> 403 this account does not hold connectors.add_custom
supported: POST /v1/changes {a server by its address, mounted on the first voice} -> 403 this account does not hold connectors.add_custom
nothing was saved: revision ae99173 before and after, no server by-address
```

## 2. Discovery (ii)

```
POST /v1/connectors/discover {url: https://oauth-stub.example.test/mcp} -> checks [public: ok; mcp: ok; auth: ok; tools: skipped]; auth {"kind":"oauth_dcr","scopes":["notes"]}; tools null
POST /v1/connectors/discover {url: https://private-stub.example.test/mcp} -> ok false; checks [public: FAILED blocked (... resolves to 10.77.5.50, which is not a public address ...); mcp: skipped ...]
POST /v1/connectors/discover {url: http://oauth-stub.example.test/mcp} -> ok false; checks [public: FAILED blocked (Its address must start with https://); ...]
connections to 10.77.5.50 (where private-stub.example.test points, and where the stand-in listens too), and requests for that name: 0
key site, without a key -> auth {"kind":"key"}; with a wrong key -> auth: FAILED bad_key; with the right key -> tools get_me (reads), proof_write_item; proposal {"get_me":"free","proof_write_item":"asks"}
```

## 3. An OAuth server added by its address and signed in (iii)

The change is the one the custom wizard builds for a server whose tools cannot be listed before sign-in: `auth: { kind: oauth }`, `gateUnclassified: true`, `readTools: []`, mounted on the chat voice, sent by the person who holds only `connectors.add_custom`.

```
POST /v1/changes -> 200, restart class render, job ...: done; steps: apply:render (no doctor) ok, units (+0 -0) ok, apply:doctor ok
before the person signs in: GET /api/mcp/connection/status/notes -> {"connectionStatus":"disconnected","requiresOAuth":true}
                            POST /api/tenant/connectors/notes/check -> 200 {"ok":false,"state":"needs_sign_in","code":"needs_sign_in","tools":0}
POST /api/mcp/notes/reinitialize -> 200 oauthRequired true, oauthUrl https://oauth-stub.example.test/authorize (response_type, client_id, code_challenge, code_challenge_method, redirect_uri, scope, state, resource)
the authorization request names redirect_uri https://proof.example.test/api/mcp/notes/oauth/callback, code_challenge_method S256, resource https://oauth-stub.example.test/mcp
302 oauth-stub.example.test/authorize -> 302 head/api/mcp/notes/oauth/callback ?code,iss,state -> the head's /oauth/success
GET /api/mcp/connection/status/notes -> {"connectionStatus":"connected","requiresOAuth":true,"authorizationState":"authorized"}
the head registered a client by dynamic registration: redirect address /api/mcp/notes/oauth/callback, client_secret_post
requests the stand-in's strict side refused during the sign-in: 0
```

## 4. Check, classify, and the writes ask (iv, v)

```
POST /api/tenant/connectors/notes/check {} -> 200 ok true, state connected, 4 tools: list_notes (readOnly true), get_note (readOnly true), create_note (readOnly false), delete_note (readOnly null)
GET /v1/state connectorChecks.notes: {"ok":true,"tools":4,"asks":4}
before the classification: POST .../check {tool: list_notes} -> 400 {"ok":false,"code":"tool_not_free"}
as supported: POST /v1/connectors/notes/classify -> 403 this account does not hold connectors.add_custom
as custom: POST /v1/connectors/notes/classify {readTools: ["get_note","list_notes"]} -> 200, job ...: done
a second classification -> 409 this connector is not waiting for its tools to be classified
rendered endpoints.agents.toolApproval: mode default; enabled true; allow, the notes entries: ["get_note_mcp_notes","list_notes_mcp_notes"]; ask []; deny []
POST .../check {tool: get_note}    -> 200 {"ok":true,"call":{"ok":true}}
POST .../check {tool: list_notes}  -> 200 {"ok":true,"state":"connected","tools":4,"call":{"ok":true,"count":3}}
POST .../check {tool: create_note} -> 400 {"ok":false,"code":"tool_not_free"}
POST .../check {tool: delete_note} -> 400 {"ok":false,"code":"tool_not_free"}
GET /v1/state connectorChecks.notes: {"ok":true,"tools":4,"asks":2,"call":{"ok":true,"count":3}}
the head's own policy function (createToolPolicyHook of @librechat/agents, run inside assistant-librechat) on that block:
  get_note_mcp_notes -> allow
  list_notes_mcp_notes -> allow
  create_note_mcp_notes -> ask
  delete_note_mcp_notes -> ask
tools the stand-in was ever asked to run, since the sign-in: get_note (ok), list_notes (ok)
over the whole run, calls to a tool the stand-in marks as a write (create_note, delete_note): 0
```

## 5. A catalog connector with a key, and one without (vi)

```
the catalog's first entry that wants a key: github (https://api.githubcopilot.com/mcp/, Authorization: Bearer <key>), check tool get_me
POST /v1/connectors/test {catalog: github}                 -> 200 {"ok":false,"status":401,"code":"auth", ...}
POST /v1/connectors/test {catalog: github, key: <wrong>}   -> 200 {"ok":false,"status":401,"code":"auth", ...}
POST /v1/connectors/test {catalog: github, key: <right>}   -> 200 {"ok":true,"status":200,"tools":2}
as supported (add_supported only): POST /v1/changes {the catalog connector and its key} -> 403 this account does not hold credentials.write
nothing was saved: no server, no credential file
as keyholder (add_supported and credentials.write): POST /v1/changes -> 200, job ...: done
saved: github auth {"kind":"header","header":"Authorization","ref":"CONN_GITHUB_KEY","scheme":"Bearer"}; catalog.match(saved) -> github
GET /v1/connectors/catalog as supported: github.added = ["github"]
as keyholder: POST /api/tenant/connectors/github/check {tool: get_me} -> 200 {"ok":true,"state":"connected", ..., "call":{"ok":true,"count":3}}
as keyholder: POST /api/tenant/connectors/github/check {tool: proof_write_item} -> 400 {"ok":false,"code":"tool_not_free"}
GET /v1/state connectorChecks.github: {"ok":true,"tools":2,"asks":1,"call":{"ok":true,"count":3}}
as supported (add_supported only): POST /v1/changes {linear} -> 200, job ...: done; linear.added = ["linear"]; POST .../linear/check -> {"ok":false,"state":"needs_sign_in"}
the key site saw credential none 1, wrong 1, ok 60 requests
```

## 6. Where the key is

```
docker inspect of 9 containers: Path, Args, Cmd, Entrypoint, labels and binds: 0; Env of the 8 other than the head's: 0; Env of the head: 1 (by design: compose hands it secrets.env)
docker logs of 9 containers: 0
the audit trail (53 entries): 0; git log -p --all of the tenant repository (7 commits): 0; tenant.yaml: 0
the vault's file for the key (111 bytes, begins "assistant-vault:v1:"): 0 (sealed)
secrets.env: 1 (by design); a positive control, a file holding the key made for the purpose, is found by the same sweep
answers of the routes the proof read (7): holding the key 0, the refused one 0; the stand-in's own log: 0
```

## What was not proven

- **A real agent turn.** The write tools' "ask" is proven from the rendered configuration, the head's own policy function run on it, the check route's refusal of each write and the stand-in's log, not from a model
  calling `create_note` and the approval card appearing. A turn needs a model, and the model double (`docs/evals-model-double.md`) answers the det tier's own servers; pointing it at this tenant's gateway, its agents and the
  card's resume route is a larger piece of work than this proof.
- **The head's expansion of the server pin.** A connector nobody on the sync account has signed in to is mounted by `sys__all__sys_mcp_<name>` (below); the sync passed and the voices were written, and the head's
  own check route lists and calls the tools as the person, but a chat turn that loads the pin's tools was not run.
- **A real vendor.** The addresses of the catalog's entries were read from each vendor's own pages and probed live once for their sign-in metadata (`sources` of each entry); no real account signed in to any of them. The
  stand-in answers as the key entry's host and as the first OAuth entry's host so the catalog's own entries are what the proof adds.
- **Google Workspace** is not in the catalog (`docs/design/DECISIONS.md`, 2026-11-02).
- **Rendering** is not part of this proof: every step of both wizards was rendered separately, 398 states at 1440 and 390 pixels, light and dark, with axe-core finding 0 violations and no horizontal scroll at 390 (a stub API and a
  static build of the head's client, see the decisions row).

## What the runs found

The first runs of this proof found four defects, each fixed before the run above:

- the proof's own: the dind has no `curl` (the head's health poll uses `wget`), the head's CA layer lost the x bit of its directory (so Node ignored the CA), and the session script did not register the models (`~/db`, not `~/db/connect`);
- **the product's**: `assistant sync` stopped with "notes exposes no tools after three attempts" the moment an OAuth connector nobody had signed in to was added, so the apply of the change that adds it failed: the sign-in comes after the
  add (adding one restarts the head), so the sync account can never have signed in yet. A per-user OAuth server whose unclassified tools ask and that no voice narrows by name is now mounted by the head's all-tools pin
  (`packages/core/open-ended-server.mjs`, `docs/tenants.md`); every other server with an empty list still stops the sync.
