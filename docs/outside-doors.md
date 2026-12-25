# Outside doors: who may enter, and what each door refuses

Status: proposed rules (25 December 2026, LOR-1838). The doors under "Today" exist and their rules hold as far as the test beside each says. The doors under "Planned" do not exist: their rules are what the card that builds them has to refuse, and nothing here is approved until the owner says so.

A **door** is any way a request reaches an installation from outside the head's own process: a browser, a machine, an app, a webhook, a link. A **rule** is a sentence a test can falsify. Each rule names the test that proves it, or the card that adds it. "Gap" means today's door has no test for the rule, or does not follow it.

Sources: the [MCP authorization specification of 28 July 2026](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) with its [client registration](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration) and [security considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations), the [MCP security best practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices), [OAuth 2.1 draft 13](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-13), [RFC 9700](https://datatracker.ietf.org/doc/html/rfc9700) and the [OWASP MCP Top 10](https://owasp.org/www-project-mcp-top-10/) (still a beta).

Spec paths below are under `apps/librechat/api/server` unless they start with `src/`.

## Rules for every door

| Rule | The head refuses | Source |
| --- | --- | --- |
| E1 | a request that does not prove who it is, unless the door is one of the listed public ones | OAuth 2.1 §5 |
| E2 | a request whose proven person cannot do the same thing in Vera at that moment (role, section, ownership, access ended) | design rule 3 |
| E3 | telling apart "not yours" from "does not exist" | |
| E4 | a credential in a URL query; a secret stored other than as a hash, or sealed where it must be read back | OAuth 2.1, MCP "Token Requirements" |
| E5 | going on after the access was taken away: the next request, and a stream in progress within a bound | design rule 6 |
| E6 | writing a secret, a token or a message's content in a log or an audit row | OWASP MCP01, MCP08 |

## Today

| Door | Who | What it reaches | Credential | How it ends |
| --- | --- | --- | --- | --- |
| Web app and its API | a person, or a guest behind the guest gate | what the person's role reaches | password, passkey or company sign-in; bearer and a host-only refresh cookie | session lifetime, Remove access |
| Invite and reset links | whoever holds the link | making one account, or one password | 32 random bytes, stored hashed, single use | 7 days or 24 hours |
| Guest session | a person from outside, invited | the allowlist in `middleware/guestSession.js` | the guest's own sign-in | its date, the inviter, an administrator |
| Shared chat link | signed-in people granted, or anyone where public links are on | a copy of one chat | the link and the grant | its expiry, "stop sharing", owner's access ended |
| Artifact ticket and public link | whoever holds the address | one artifact's files | a signed ticket (1 h) or a 192-bit token in the path | the hour; the switch; the artifact closing |
| Connected machine relay (`/api/machines/remote`) | a person's own computer | their memory, skills, rules, connectors, browsers, granted keys, projects, artifacts | `vm_` key, hashed; pairing by ticket and approval code | disconnect, Remove access; **no end date** |
| Inbox (`POST /api/tenant/inbox`) | a configured sender | writes a message into one person's chat as Vera | a bearer token per sender | removed from the tenant file |
| Tracker webhooks (`/hooks/linear`, `/hooks/github`) | the tracker | one POST each, to the code service | the tracker's signature over the body | the installation removed |
| Agent API (`/api/agents/v1`, keys at `/api/api-keys`) | a program of a person whose role holds `REMOTE_AGENTS` (by the head's default roles, administrators) | runs agents as that person | an API key | key deleted, Remove access |
| Per-user Google authorization server (`/register`, `/authorize`, `/token`, `/consent` ...) | an installation with an `oauth-user` server | its own Google grants | its own OAuth | that server's |
| Slack and channel service routes (`/api/channels`) | the channel service, where configured | conversations of the channel | a service token and signed Slack requests | configuration removed |
| Apps sandbox name (`apps.<domain>`) | any browser | one static page | none, no cookie passes | with the ingress |
| Public pages | anyone | legal pages, `/health`, the sign-in page, the client installer | none | |

The agent API and the channel routes are not in the design's "one door": they are upstream's, and the design that opens `/mcp` has to say what becomes of them.

### What today's doors refuse

| # | Rule: the door refuses | Test |
| --- | --- | --- |
| T1 | a guest on any route outside the allowlist, any method, routes added later included | `guestRoutes.spec.js`, "answers a guest 403 on every route outside the allowlist, whatever its method" |
| T2 | an expired or ended guest, on a session already open | `routes/__tests__/tenantGuests.spec.js` |
| T3 | a relay call with a missing, unknown or revoked key, a machine without the flag, or a person who lost the section | `routes/__tests__/machinesRemote.connectors.spec.js`, "refuses a missing or unknown key, ..." and "checks the person on every call" |
| T4 | a pairing ticket used twice, expired, or approved by another person; more than three open | `routes/__tests__/machines.spec.js`, "spends a ticket once even when two machines ask at the same moment", "never lets another person approve or refuse a request", "allows three open tickets per person and not a fourth" |
| T5 | guessing tickets and poll tokens | `routes/__tests__/machinesRemote.limits.spec.js` |
| T6 | from a machine, a tool no voice of the person holds, one the policy denies, and a call that would ask by its arguments | `routes/__tests__/machinesRemote.connectors.spec.js`, "keeps a tool the tool policy denies outright out of the list ...", "refuses, rather than asks, ..." |
| T7 | a key not granted to this machine and person; a key value in a log | `routes/__tests__/machinesRemote.secrets.spec.js`, "relays a refusal with its code", "never logs a value" |
| T8 | an inbox post with an unknown or missing token, and reaching another sender's person | `routes/tenant.test.js`, "answers 401 with no hint ...", "delivers to the user mapped from token A, not token B" |
| T9 | an unsigned, old or replayed tracker delivery, and an empty webhook secret | `src/services/code/linear-intake.test.mjs`, "a payload that is not signed ...", "a captured delivery sent again ..."; `src/services/code/github-issues.test.mjs`, a delivery signed with another secret is a 401. **Gap**: no replay test for the GitHub door |
| T10 | anything but a small POST on a webhook path at the proxy | `src/install/caddy.test.mjs`, "Vera Code's webhook is the one path ..." |
| T11 | a wrong, foreign or closed public artifact link, and framing by another site | `routes/__tests__/publishedArtifacts.public.spec.js`, `publishedArtifacts.frame.spec.js` |
| T12 | an artifact page reading the head's storage or session | `routes/__tests__/publishedArtifacts.sandbox.spec.js` |
| T13 | anything on the sandbox name but the one page, with no cookie either way | `src/install/caddy.test.mjs`, "the apps name answers the sandbox page and nothing else" |
| T14 | an App view calling a tool that is denied, asks or is unclassified | `routes/__tests__/mcp.spec.js`, "POST /app-tool-call and the approval policy" |
| T15 | a person reaching another's artifacts, pages, memory, gates | `src/tenant/scope.mjs` and each service's own tests ([multi-user.md](multi-user.md), "Who owns a record") |

### Gaps of today's doors

- A machine key has no end date (LOR-1846).
- An artifact ticket is not bound to a person, and a public artifact link and a watch outlive Remove access ([multi-user.md](multi-user.md), "Ending a person's access").
- No single page lists what can enter (LOR-1844).
- The agent API is not on any list of what enters, and its keys are not covered by this project's rules. Whether to close it is for the owner; LOR-1844 has to list its keys either way.

## Planned: outside apps at `/mcp`, and keys for programs

### Off and limits

| # | The head refuses | Test (card) |
| --- | --- | --- |
| P1 | everything at `/mcp`, at the authorization endpoints and at their metadata (404) while the feature is off | LOR-1839 |
| P2 | a kind, a connector, a voice, a write or an app the administrator did not open, at once for accesses already given | LOR-1839 |
| P3 | a person whose role may not connect apps, and a guest, at consent and at every call | LOR-1839, LOR-1840 |

### Sign-in (the authorization server)

| # | The head refuses | Source | Test |
| --- | --- | --- | --- |
| S1 | an authorization request with no PKCE `S256` challenge, and a code exchanged with the wrong verifier or a second time (which also revokes what the first gave) | OAuth 2.1 §4.1, §7.5 | LOR-1840 |
| S2 | a `redirect_uri` that is not exactly one of the client's (loopback ports aside, as RFC 8252) and any scheme but `https` or loopback `http` | security best practices, "Redirect URI Validation" | LOR-1840 |
| S3 | an authorization response without `iss`; metadata that does not say `authorization_response_iss_parameter_supported` | RFC 9207 | LOR-1840 |
| S4 | issuing a code without the person's consent for **that client**: a new client, a changed redirect URI or a wider request asks again | "Confused deputy" | LOR-1840 |
| S5 | a consent page that can be framed, that has no CSRF protection, or does not show the client's name, the redirect host and what is asked, with a warning for a loopback-only client | best practices "Consent UI"; localhost impersonation | LOR-1837, LOR-1840 |
| S6 | a token request without `resource` naming this installation's `/mcp`, or one naming another | RFC 8707 | LOR-1840 |
| S7 | an access token that lives more than minutes; a refresh token used twice (the whole grant ends) | OAuth 2.1 §4.3, RFC 9700 §4.14 | LOR-1840 |
| S8 | a Client ID Metadata Document that is not HTTPS with a path, whose `client_id` is not its own URL, that resolves to a private, loopback or link-local address, redirects there, is larger than a few KB or takes more than seconds | CIMD draft §6; "SSRF Against Authorization Servers" | LOR-1840 |
| S9 | dynamic client registration, unless a client the owner wants needs it; then only what LOR-1836 records | deprecated 28 July 2026 | LOR-1836, LOR-1840 |
| S10 | a sign-in that skips company sign-in where the installation has it | | LOR-1840 |

### The MCP endpoint

| # | The head refuses | Source | Test |
| --- | --- | --- | --- |
| M1 | a request without a token, with 401 and `WWW-Authenticate` naming the protected resource metadata (RFC 9728) | authorization spec | LOR-1841 |
| M2 | an expired, revoked or foreign token, and a token whose audience is not `/mcp` of this installation; it never passes a token it received to anything | "Token Passthrough", "Token Handling" | LOR-1841, LOR-1842 |
| M3 | an `Origin` header that is not allowed (DNS rebinding) | Streamable HTTP transport | LOR-1841 |
| M4 | a tool the person did not tick: not listed, and refused when called by name; checked at every call against the role, the sections, the limits, the grant and the tool's state | design rules 3 and 4 | LOR-1841 |
| M5 | a write under a read-only grant, with 403 `insufficient_scope` naming the scope; a scope never widens without a new consent | "Scope Challenge Handling" | LOR-1842 |
| M6 | an argument that names a person, an archive or a path: the head fills them from the token | design; OWASP MCP02 | LOR-1841 |
| M7 | answering with an address, a path or a host name of the installation, a credential or a key's value | design rule 5 | LOR-1841, LOR-1842 |
| M8 | a tool whose name, description or schema changed since it was accepted: it leaves the list until accepted again | OWASP MCP03 | LOR-1842 |
| M9 | a handle (a run, a draft, a page) that was made for another person, whatever the token says | "State Handle Hijacking" | LOR-1841 |

### Writes, records and limits

| # | The head refuses | Test (card) |
| --- | --- | --- |
| W1 | a write that asks in the chat running without a yes given in Vera, showing the app's name and the real arguments; no answer is a no | LOR-1843 |
| W2 | a yes used for another call: changed arguments, another tool, a second time | LOR-1843 |
| W3 | a write the app alone claims was confirmed (its own dialog or a remembered yes counts for nothing) | LOR-1843 |
| R1 | a call with no record (person, app, tool, outcome, time; never contents) | LOR-1845 |
| R2 | calls past the per-app and per-person limits of rate, size and time, without slowing the chat | LOR-1845 |

### Keys for programs

| # | The head refuses | Test (card) |
| --- | --- | --- |
| K1 | a key past its date (90 days at most), a revoked one, one sent in a URL | LOR-1846 |
| K2 | anything outside the choices the key was made with; a write not ticked | LOR-1846 |
| K3 | showing a key a second time, or storing it other than hashed | LOR-1846 |

## The attacks, and what stops them

| Attack | Rules |
| --- | --- |
| A stolen token or key | S7, K1, E5, R2, LOR-1845's notice |
| A token meant for another service, or ours replayed elsewhere | S6, M2, S3 |
| Consent skipped (static client, remembered cookie, clickjacking) | S4, S5 |
| A hostile text makes an app write | W1, W2, W3, M5 |
| One person reaching another | E2, E3, M6, M9, T15 |
| A malicious client description reaching inside the installation | S8 |
| A compromised app reading everything | M4, P2, R2 |

The OWASP MCP Top 10 entries these cover: MCP01 tokens (E4, E6, S7), MCP02 excessive permissions (M4, M5), MCP03 tool poisoning (M8), MCP06 prompt injection through content (W1, W2, W3), MCP07 authorization (M1, M2), MCP08 audit (R1), MCP10 context over-sharing (M6, M7). Supply chain (MCP04), command injection (MCP05) and unlisted servers (MCP09) are outside this page.

LOR-1847 turns every row of "Planned" into a test in CI, runs the MCP conformance suite, and has someone who did not write the doors review them.
