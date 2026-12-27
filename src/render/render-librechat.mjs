#!/usr/bin/env node
// Renders `librechat.yaml` from a loaded tenant. The hand-written file this replaces
// (`deploy/compose/librechat.yaml`) carries 20 to 60 lines of decision comments per MCP server;
// those move to `docs/develop/servers/<name>.md` (one file per server, in this repo since they explain
// PRODUCT decisions, not a tenant's own reasons) and this renderer emits one line pointing at
// each in their place.
//
// This module only builds and returns YAML text. It never writes a file and never shells out to
// docker: the caller (the CLI) decides where the result lands and whether
// anything is restarted.
//
// `modelSpecs` here carries the `agent_id` the last `sync-agents.mjs --write` remembered for each
// voice (`<state dir>/agents.json`, passed in as `agentIds`), and an empty one for a voice it has
// never synced. `sync-agents.mjs` still rewrites the block between its own `# >>> generated ...
// # <<< end generated modelSpecs` markers on every run; what the ids here buy is that a render
// followed by a sync that fails (a ceiling crossed, a server it refuses) leaves the head on the
// agents it already had instead of on empty ids, which made every voice answer "Model spec
// mismatch" (measured 2026-10-15 and again 2026-10-20, from a change saved in Settings).
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { featureOf } from "../tenant/tenant.mjs";
import { liveServers } from "../tenant/assignment-tools.mjs";
import { textIn } from "./tenant-text.mjs";
import { legalPage } from "./render-legal.mjs";
import { SANDBOX_PATH, appsSandbox } from "../tenant/apps-host.mjs";
import { isBrowserMount } from "../../guard/gated-tools.mjs";
import { offersHandoff, profileOfMount, wantsWorkspaceTools, withShimFlag, TURN_TABS_FLAG, WORKSPACE_TOOLS_FLAG } from "../services/browser-broker/profile-mount.mjs";
import { identityPlaceholder, identityServers } from "../tenant/access-export.mjs";
import { IDENTITY_HEADER } from "../secrets/identity.mjs";
import { agentMode } from "../tenant/capabilities.mjs";
import { BANK_PLACEHOLDER } from "../tenant/memory-bank.mjs";
import { runsHindsight } from "../services/memory-gate/hindsight-compose.mjs";
import { fileStrategyConfig } from "../tenant/file-storage.mjs";
import { MEMORY_GATE_KEY_ENV } from "../services/memory-gate/gate-key.mjs";
import { CREDENTIAL_ENV_ALIASES } from "./render-env.mjs";
import { credentialOf, libreChatProviderName, providerOfRef, splitModelRef } from "../providers/model-providers.mjs";
import { API_KEY_ENV, DEFAULT_SUBSCRIPTION_PROXY_PORT, subscriptionProxyUrl } from "../providers/subscription-proxy.mjs";
import { HEAD_WATCH_FILE, hasAskingRules, isWatchedServer } from "../shared/tool-watch.mjs";
import { entryOf } from "../services/settings/tool-levels.mjs";
import { CATALOG_DIRECTORIES, CATALOG_MESSAGES } from "../services/settings/connector-catalog/messages.mjs";
import { QUESTIONS, scopeQuestions } from "../services/settings/connector-catalog/questions.mjs";
import { chatPolicy } from "../services/settings/connector-catalog/chat.mjs";

const DEFAULT_DOCS_DIR = "docs/develop/servers";

// Everything below `interface:` that is not derived from the tenant is a fixed platform
// decision (see the header comment in `deploy/compose/librechat.yaml`, which this reproduces):
// the picker offers only the tenant's own voices (no bare-model escape hatch through the UI),
// schedules are on with the caps `interface.schedules` needs to survive a scheduled fire (see
// that file's comment on `modelSpecs.enforce: false`; no `use`/`create` here, see below), agents stay usable (to talk to the voices;
// whether anyone builds one is `access.agents`, `buildInterface` below), the marketplace
// and prompt/bookmark surfaces are off, and file search / code execution are off
// because nothing behind them runs in this deployment yet. None of this is tenant-configurable
// today; the schema has no fields for it, so it is not being silently dropped, it never
// existed as a tenant concern.
const STATIC_INTERFACE = {
  modelSelect: false,
  presets: false,
  parameters: false,
  contextUsage: true,
  contextCost: true,
  // No `use` or `create` on purpose: an object that names them is permission intent, and the head would write SCHEDULES.USE and CREATE into the USER and ADMIN documents at every
  // start, over what `sync-roles` wrote from the member role's `schedules` section. Left out, the head seeds the bits only when the document has none (a first start, `true`), the feature
  // stays on (the runtime reads `use: false` as the stop, nothing else), and `sync-roles` is the one place that says who holds them.
  schedules: {
    maxPerUser: 10,
    minIntervalMinutes: 30,
    autoDisableAfterFailures: 3,
    fireConcurrency: 1,
  },
  marketplace: {
    use: false,
  },
  mcpServers: {
    use: true,
    create: false,
    share: false,
    public: false,
  },
  prompts: {
    use: false,
    create: false,
    share: false,
    public: false,
  },
  bookmarks: false,
  multiConvo: false,
  // `sharedLinks` is left out on purpose: sharing a chat is the `sharing` capability of a role, written into the SHARED_LINKS bits of the role documents by
  // `sync-roles` (`sections.mjs`), and a value here would re-seed the USER and ADMIN documents at every start of the head. Never a public link by default.
  fileSearch: false,
  fileCitations: false,
  runCode: false,
  // `webSearch` is left out for the same reason: the model's own web search is a bit `sync-roles` writes from the `websearch` connector (`holdsWeb`), and a value here would
  // give it back to a member role that dropped the connector at every start of the head. A first start seeds it on (the head's default).
};

/**
 * Builds `interface.customWelcome` / `.privacyPolicy` / `.termsOfService` plus the static
 * toggles. `legal.privacy`/`legal.terms` name markdown SOURCE files (`legal/privacy.md`);
 * what a browser can actually render is the HTML `renderLegal` (see below) writes next to
 * them, at the same path with a `.html` extension, so the URL here points at that instead of
 * the markdown file itself. `tenant.footer` is NOT here: the fork's
 * `interfaceSchema` (packages/data-provider/src/config.ts) has no `customFooter` key and
 * strips one this file would carry (verified against `product`), so the footer renders as
 * `CUSTOM_FOOTER` in librechat.env instead (`render-env.mjs`), which is the path
 * `api/server/routes/config.js` and the client's Footer component actually read.
 */
function buildInterface(tenant) {
  const base = `https://${tenant.domain}`;
  // `tenant.retention.conversationsDays` is in days because that is the unit a
  // retention decision is written in; LibreChat's `interface.temporaryChatRetention` is in
  // hours, min 1, max 8760 (fork's packages/data-provider/src/config.ts:2006), and
  // `retentionMode` is the `temporary | all` enum (config.ts:1961-1964, default `temporary`
  // at config.ts:2009). The schema caps the field at 365 days, so days * 24 can never
  // exceed 8760 and the rendered file always parses. Under `mode: all` the fork's
  // `createChatExpirationDate` (packages/data-schemas/src/utils/tempChatRetention.ts:81-97)
  // falls back to `temporaryChatRetention` when `generalChatRetention` is unset, so the one
  // rendered hours value is genuinely the expiry for every conversation, not just
  // temporary ones.
  const retention = tenant.retention
    ? {
        temporaryChatRetention: tenant.retention.conversationsDays * 24,
        retentionMode: tenant.retention.mode,
      }
    : {};
  return {
    // The head serves one welcome, one footer and one link per policy, so each is the tenant's
    // default language. A policy given in several languages is one page that opens in the reader's
    // own (`render-legal.mjs`). A translated welcome, footer or voice text reaches the head as
    // `TENANT_TEXTS` in the env (`render-env.mjs`), and the client swaps in each reader's language
    // over this default text (`docs/self-host/tenants.md`, "`domain`, `locale`, texts, `legal`").
    customWelcome: textIn(tenant, tenant.welcome),
    privacyPolicy: { externalUrl: `${base}/${legalPage(tenant, "privacy").url}`, openNewTab: true },
    termsOfService: { externalUrl: `${base}/${legalPage(tenant, "terms").url}`, openNewTab: true },
    ...STATIC_INTERFACE,
    // Agents are usable (every voice is one). `create` is left out on purpose: `interface` seeds the USER and the ADMIN role documents alike at every start of the
    // head, and a `create` here gave every member agent creation back whatever the member role's `agents` section says. The sync account is an administrator that
    // writes the voices through the agent routes, which need ADMIN's AGENTS.CREATE: the head seeds it on when the document has none (a first start) and nothing takes
    // it away. Who builds an agent is decided elsewhere: `disableBuilder` below, the rail's section list, the head's builder gate and the role documents `sync-roles`
    // writes (`src/tenant/sections.mjs`, which `render-librechat.test.mjs` holds this block against).
    agents: { use: true, share: false, public: false },
    ...retention,
  };
}

/** The header the memory gate reads a mount's own tags from (`src/services/memory-gate/gate.mjs`): a group memory's author. A voice's tags are not here: the gate adds them from the tenant file, by which voice is calling (`voices[].client`). */
const MEMORY_TAGS_HEADER = "X-Memory-Tags";

/** The tag a group memory's writes carry for who made them; the head fills the key from the verified session (`tenantMcp.js`). */
const AUTHOR_TAG = "by:{{VERA_USER_KEY}}";

/**
 * The memory mount of a server declared `scope: user`. The URL must mount ONE bank (`.../mcp/<identity>/`), and
 * that segment becomes the placeholder the head replaces per user (`memory-bank.mjs`): the model of one person then holds
 * a URL that names its own bank and nothing else. A multi-bank mount (`.../mcp/`) takes the bank as a tool argument, so
 * it is refused here rather than rendered.
 */
function perUserBankUrl(server) {
  const url = server.transport.url;
  const segment = `/mcp/${encodeURIComponent(server.identity)}/`;
  if (!url.includes(segment)) throw new Error(`render-librechat: server "${server.name}" is scope "user", so its url must mount the single bank "${server.identity}" (…${segment}), not a multi-bank endpoint`);
  return url.replace(segment, `/mcp/${BANK_PLACEHOLDER}/`);
}

/** One `mcpServers.<name>` entry, transport- and auth-shaped per `tenant.mjs`'s discriminated unions. */
function buildServerEntry(server, tenant) {
  const entry = {};
  if (server.transport.kind === "streamable-http") {
    entry.type = "streamable-http";
    entry.url = server.memory === "personal" ? perUserBankUrl(server) : server.transport.url;
  } else {
    entry.type = "stdio";
    entry.command = server.transport.command;
    entry.args = server.transport.args;
    if (server.transport.env) {
      entry.env = Object.fromEntries(Object.entries(server.transport.env).map(([variable, ref]) => [variable, `\${${ref}}`]));
    }
    // The browser guard's shim labels every decision it logs with who started the run,
    // from its own environment (never a tool argument). A server LibreChat launches is a chat a
    // person is in; the shim itself defaults to `unknown` so a launcher that forgot says so.
    if (server.transport.args.some((a) => String(a).endsWith("browser-guard/mcp-shim.mjs"))) {
      // The key the service demands on /browser-gate/secret/* and /challenge, from the head's env (`secrets.env`).
      entry.env = { ...entry.env, BROWSER_INITIATOR: "person", BROWSER_GATE_KEY: "${BROWSER_GATE_KEY}" };
      // The tabs a chat's turn opens are closed when it ends, on every browser mount.
      if (isBrowserMount(server.name)) entry.args = withShimFlag(entry.args, TURN_TABS_FLAG);
    }
    // A mount that hands its own profile's screen over (`--handoff-tools`) is told which profile and where the escalation service is by its
    // environment, never by an argument or a tool argument: the URL names the profile and the bearer is the head's key the shim already holds
    // (`BROWSER_GATE_KEY`, above). Who is asking is the head's signature in each call's `_meta` (`shimIdentityMeta`): the shim holds no key that
    // signs. `{{LIBRECHAT_USER_ID}}` resolves in a stdio env as in a header and makes the process that person's own, as before.
    if (offersHandoff(server)) {
      entry.env = {
        ...entry.env,
        BROWSER_HANDOFF_URL: `${new URL(BROWSER_GATE_URL).origin}/handoff/${profileOfMount(server)}`,
        BROWSER_USER_ID: "{{LIBRECHAT_USER_ID}}",
      };
    }
    // A browser mount whose voice also mounts the workspace saves files from its profile into that voice's folder (`--workspace-tools`, `guard/workspace-tools.mjs`). The flag is the renderer's, not the
    // tenant file's. The shim is told where the workspace service is, the bearer it takes (the head's own, as the `workspace` server entry presents it) and which mount it is, by its environment
    // and never by an argument; whose files these are comes from the head's signed identity in each call, so no key that signs is added.
    if (wantsWorkspaceTools(tenant, server)) {
      const workspace = tenant.servers.find((s) => s.name === "workspace");
      entry.args = withShimFlag(entry.args, WORKSPACE_TOOLS_FLAG);
      entry.env = {
        ...entry.env,
        BROWSER_WORKSPACE_URL: new URL(workspace.transport.url).origin,
        BROWSER_WORKSPACE_KEY: `\${${workspace.auth.ref}}`,
        BROWSER_WORKSPACE_MOUNT: server.name,
      };
    }
  }

  if (server.memory) {
    // A memory mount authenticates to the memory gate with the head's own key, never with Hindsight's (the gate
    // keeps that one). A group memory also says who wrote, filled per request. What a voice's writes carry beyond that
    // (`client:<slug>`) is not rendered: the head tells the gate which agent is calling and the gate reads the voice's tags from the tenant file.
    entry.requiresOAuth = false;
    entry.headers = { Authorization: `Bearer \${${MEMORY_GATE_KEY_ENV}}`, ...(server.memory === "group" ? { [MEMORY_TAGS_HEADER]: AUTHOR_TAG } : {}) };
  } else if (server.name === "escalation" && server.transport.kind === "streamable-http") {
    // The escalation service's own server (the handoff tools): its door is the head's key, the one the head already holds for that service's other routes, so the
    // tenant file names no credential for it (`auth: { kind: none }`), exactly as a memory mount names none for the gate's key.
    entry.requiresOAuth = false;
    entry.headers = { Authorization: "Bearer ${BROWSER_GATE_KEY}" };
  } else if (server.auth.kind === "none" && server.transport.kind === "streamable-http") {
    // The tenant says the server takes no sign-in: a server that also advertises OAuth discovery (an optional sign-in) would otherwise be held behind "connect" by
    // LibreChat's auto-detect, for every person and on every machine the relay serves.
    entry.requiresOAuth = false;
  } else if (server.auth.kind === "header") {
    entry.requiresOAuth = false;
    entry.headers = { [server.auth.header]: `${server.auth.scheme} \${${server.auth.ref}}` };
  } else if (server.auth.kind === "oauth") {
    const { authorizationUrl, tokenUrl, clientIdRef, clientSecretRef, scope, redirectUri, tokenExchangeMethod, connect } = server.auth;
    const hasExplicitClient = Boolean(authorizationUrl || tokenUrl || clientIdRef || clientSecretRef);
    if (connect) {
      // Vera's app: the head holds no secret. The client id and the three addresses name the connect service, so a sign-in stored under another client or
      // another service reads as stale and is made again.
      const base = tenant.connect.url.replace(/\/+$/, "");
      entry.requiresOAuth = true;
      entry.oauth = {
        authorization_url: `${base}/start`,
        token_url: `${base}/v1/token`,
        revocation_endpoint: `${base}/v1/revoke`,
        client_id: `vera-connect:${connect}`,
        connect_url: base,
        connect_provider: connect,
        ...(scope ? { scope } : {}),
      };
    } else if (hasExplicitClient) {
      // LibreChat's own OAuth (a registered client, not Dynamic Client Registration):
      // `requiresOAuth` is asserted explicitly rather than left to auto-detect.
      entry.requiresOAuth = true;
      entry.oauth = {
        ...(authorizationUrl ? { authorization_url: authorizationUrl } : {}),
        ...(tokenUrl ? { token_url: tokenUrl } : {}),
        ...(clientIdRef ? { client_id: `\${${clientIdRef}}` } : {}),
        ...(clientSecretRef ? { client_secret: `\${${clientSecretRef}}` } : {}),
        ...(scope ? { scope } : {}),
        ...(redirectUri ? { redirect_uri: redirectUri } : {}),
        ...(tokenExchangeMethod ? { token_exchange_method: tokenExchangeMethod } : {}),
      };
    } else if (scope) {
      // Dynamic Client Registration (a per-user OAuth server): no client id/secret to place,
      // so no `oauth` block at all and `requiresOAuth` is left to auto-detect.
      entry.oauth = { scope };
    }
  } else if (server.auth.kind === "oauth-user") {
    // The authorization server is the compose service itself (its own DCR endpoint,
    // PKCE, session-to-email binding). Like the DCR arm above, there is no client id/secret to
    // place in the config - LibreChat registers itself with the AS at runtime - but unlike a
    // vendor AS, `requiresOAuth` is asserted explicitly: the fork's own gate
    // (`packages/api/src/mcp/utils.ts:505-510`, `product` read 2026-09-22) treats a connection
    // as user-scoped when `requiresOAuth === true` OR an `oauth` block is present, and an eager
    // server-side tool sync (`startup`) may only run when neither holds; asserting it here makes
    // that intent a fact of the rendered file rather than a guess the SDK makes per server.
    entry.requiresOAuth = true;
    // `scope` is optional here exactly as on `oauth`: unset means LibreChat's DCR request asks
    // for the scopes the AS advertises (`scopes_supported`, which the gws server derives from
    // its own enabled tool set), the upstream model, and the reason a tenant pins nothing. A
    // pinned scope overrides that list, so it must stay in step with the services the compose
    // service enables; see docs/develop/servers/gws.md.
    if (server.auth.scope) entry.oauth = { scope: server.auth.scope };
  }
  // auth.kind === "none": neither `headers` nor `oauth`, and no `requiresOAuth` key.
  // On an installation with several users the host services that scope what they do to a person (dispatch, the
  // watcher, pages, artifacts) are told who is calling by a header the head fills in per request with that person's signed
  // identity (`identity.mjs`), never by anything the model passes. The placeholder is replaced by the head; it is not a
  // LibreChat variable, so a head that does not know it sends it as it is and the service refuses it.
  const audience = identityServers(tenant)[server.name];
  if (audience) entry.headers = { ...entry.headers, [IDENTITY_HEADER]: identityPlaceholder(audience) };

  if (server.serverInstructions !== undefined) entry.serverInstructions = server.serverInstructions;
  // `limit` renders as the fork's own per-server `description` (see `tenant.mjs`'s
  // ServerSchema comment for the client component that shows it). LibreChat's
  // `MCPOptionsSchema` accepts it on every transport (`BaseOptionsSchema`, the fork's
  // `packages/data-provider/src/mcp.ts:175`), and the config load passes the whole
  // `mcpServers` block through `configSchema.strict()` (the fork's
  // `api/server/services/Config/loadCustomConfig.js:119`), so an unsupported key here would
  // fail the boot - `description` is supported, and it is the only field a user actually
  // reads.
  if (server.limit !== undefined) entry.description = server.limit;
  // The display name (`BaseOptionsSchema.title`, `packages/data-provider/src/mcp.ts`), in the tenant's
  // default language; the client reads it for a browser mount's card header.
  if (server.title !== undefined) entry.title = textIn(tenant, server.title);
  // What a write here saves is read by everyone on the installation: the approval card says so in the person's language
  // (`BaseOptionsSchema.groupMemory`, the client's `approval/wording.ts`).
  if (server.memory === "group") entry.groupMemory = true;
  // The prefixes whose links in a result are files (`BaseOptionsSchema.fileLinks`, the fork's
  // `packages/data-provider/src/mcp.ts`, read by `api/server/services/mcpFileLinks.js`). Emitted only
  // when declared, so a server that declares none renders byte-identical to before.
  if (server.fileLinks?.length > 0) entry.fileLinks = server.fileLinks;
  // The public origin its links carry when it is not the transport's (`BaseOptionsSchema.fileLinkOrigin`): the head recognises a link on it and fetches it from the transport's origin.
  if (server.fileLinkOrigin !== undefined) entry.fileLinkOrigin = server.fileLinkOrigin;
  // The tools whose results carry the links (`BaseOptionsSchema.fileLinkTools`): a link in any other tool's result is left as written.
  if (server.fileLinkTools?.length > 0) entry.fileLinkTools = server.fileLinkTools;
  // The hosts whose pictures the head fetches by itself for a card bound to this server's results (`BaseOptionsSchema.imageHosts`).
  if (server.imageHosts?.length > 0) entry.imageHosts = server.imageHosts;
  // The arguments that take a file of the calling voice's workspace folder (`BaseOptionsSchema.fileRefs`, read by the head's
  // `api/server/services/mcpWorkspaceFiles.js` and by the catalog that widens those arguments' schema). Emitted only when declared.
  if (server.fileRefs?.length > 0) entry.fileRefs = server.fileRefs.map(({ tool, argument, shape, sha256, mimeType }) => ({ tool, argument, shape, ...(sha256 ? { sha256 } : {}), ...(mimeType ? { mimeType } : {}) }));
  // OpenWA returns a message's media only as base64 inside the result; the head turns it into files
  // (`BaseOptionsSchema.inlineFiles`, read by `api/server/services/mcpInlineFiles.js`). Only the hosted openwa kind carries it.
  if (server.hosted?.kind === "openwa") entry.inlineFiles = true;
  // The tools that send a message to a person, and which argument is what (`BaseOptionsSchema.messageTools`): the head sends a
  // step's messages first and in order, and draws their card from this.
  const messageTools = CATALOG_MESSAGES[entryOf(server)?.id];
  if (messageTools) entry.messageTools = messageTools;
  const messageDirectory = CATALOG_DIRECTORIES[entryOf(server)?.id];
  if (messageDirectory) entry.messageDirectory = messageDirectory;
  // The workspace server's two chat-file tools are carried out by the head (`BaseOptionsSchema.workspaceChatFiles`, `api/server/services/mcpWorkspaceChat.js`).
  if (server.name === "workspace") entry.workspaceChatFiles = true;
  // What a voice another voice delegates to holds from its first step (`BaseOptionsSchema.loadedWhenDelegated`): the memory rule has
  // it recall first, and its skills run through the sandbox. Without them its model searches for both before it does anything.
  if (server.name === "workspace") entry.loadedWhenDelegated = ["run"];
  if (server.memory === "personal") entry.loadedWhenDelegated = ["recall"];
  entry.timeout = server.timeout;
  entry.chatMenu = server.chatMenu;
  // A browser's calls depend on each other (click, then type, then snapshot), so the head runs a step's calls to it in written order.
  if (isBrowserMount(server.name)) entry.sequential = true;
  return entry;
}

/** Appends the `_mcp_<server>` suffix `toolApproval` patterns are matched against at runtime. */
function withServerSuffix(pattern, serverName) {
  return `${pattern}_mcp_${serverName}`;
}

// The card text a `toolApproval.ask` pause from a `writeTools` declaration shows. Upstream's
// `reason` is one endpoint-level template with `{tool}` interpolated by the SDK
// (`createToolPolicyHook.mjs:14-17`, `formatReason`); the fork surfaces it in the approval
// card (`client/src/components/Chat/Messages/Content/ApprovalContext.tsx:103`). English because it
// is what the model is told: a person never reads it, the client words the card itself from its
// locale keys (`client/src/components/Chat/approval/wording.ts`) for the tool's server.
const WRITE_TOOLS_REASON =
  "`{tool}` is a write action this tenant requires you to approve before it runs. It has not happened yet: approve to let it through, edit the arguments first if they are almost right, or reject to stop it.";

// The PreToolUse hook that asks a browser mount's gated calls in the chat (see
// `guard/chat-approval-hook.mjs`, docs/develop/servers/browser.md "Confirming a browser
// action in the chat"). The head loads it from the same read-only mount as the shim, and reaches
// the escalation service on the host's loopback (the head's compose service runs on the host
// network), the address the shim defaults to.
const BROWSER_HOOK_MODULE = "/app/browser-guard/chat-approval-hook.mjs";
const BROWSER_GATE_URL = "http://127.0.0.1:8321/browser-gate";
// Plain substring, not a pattern: the SDK compiles a matcher with its own nested-quantifier and length
// checks and a rejected one matches nothing (the hook would silently never run). The hook itself
// filters to the browser mounts and the gated tools.
const BROWSER_HOOK_MATCHER = "_mcp_browser";


/**
 * `{ <mount name>: <CDP port> }` for every browser mount, the port read from the mount's own
 * `--browserUrl` argument: the hook needs it to read the profile's open pages, the same way the
 * shim does, so the call it asks about hashes to the call the shim will later decide.
 */
function browserPorts(servers) {
  const ports = {};
  for (const server of servers) {
    if (!isBrowserMount(server.name) || server.transport.kind !== "stdio") continue;
    const args = server.transport.args.map(String);
    const at = args.indexOf("--browserUrl");
    const port = at === -1 ? NaN : Number(new URL(args[at + 1] ?? "http://invalid").port);
    if (Number.isInteger(port) && port > 0 && port < 65536) ports[server.name] = port;
  }
  return ports;
}

/**
 * Collects every server's `approval.deny`/`.ask` plus the `writeTools` into the
 * endpoint-level `toolApproval` block.
 *
 * `writeTools` merges into `ask`, not into a block of its own, because upstream has exactly
 * one per-tool approval surface: `endpoints.agents.toolApproval`
 * (the fork's `packages/data-provider/src/config.ts:1014-1037`, mounted at :1416). Its list
 * entries are evaluated by the SDK outside the model (`deny -> ask -> allow -> bypass`, the
 * fork's
 * `node_modules/@librechat/agents/dist/esm/hooks/createToolPolicyHook.mjs:36-43`, verified
 * by running that exact hook against these patterns), and an `ask` match suspends the run to
 * the checkpointer for an in-chat approve/reject/edit card no model judgement can wave
 * through (`packages/api/src/agents/hitl/policy.ts:14`'s `DEFAULT_REVIEW_DECISIONS`; the
 * resume route re-enforces the allowed decisions server-side,
 * `api/server/controllers/agents/resume.js:358-363`). The issue's `deny` fallback branch is
 * therefore not needed: upstream does support per-tool approval, and `deny` would refuse the
 * write outright where the tenant asked for a click.
 *
 * Deduplicated because a pattern may legitimately appear in both `approval.ask` (named by a
 * hand-curated list) and a server's `writeTools`; one card cannot be raised twice.
 *
 * The merge is unconditional, deliberately not switched on `features.escalation`: that flag
 * owns the browser guard's escalation service (`src/services/escalation/browser-gate.mjs`,
 * `guard/mcp-shim.mjs`), a different surface. LibreChat's own card IS the
 * structural gate already proved against a live chat (the four proofs in
 * `docs/develop/write-approval-gate.md`), and conditioning it off the flag would delete the working
 * gate from the tenant that has run it longest. What escalation changes instead is curation:
 * a server whose writes the browser guard already asks for in the chat (`browser`) MUST NOT also list them
 * in `writeTools`, or the same click is confirmed twice through two UIs, the rule the
 * browser paragraph already states for `approval.ask`.
 */
/** Which catalog connector each mounted server is; Wix is added by its address and has no catalog entry. */
const mountedConnectors = (servers) =>
  servers.map((server) => ({ name: server.name, connector: entryOf(server)?.id ?? (server.transport?.url && URL.parse(server.transport.url)?.hostname === "mcp.wix.com" ? "wix" : undefined) }));

function buildToolApproval(servers) {
  const deny = [];
  const ask = [];
  const pushAsk = (pattern) => {
    if (!ask.includes(pattern)) ask.push(pattern);
  };
  let declaresWriteTools = false;
  for (const server of servers) {
    for (const pattern of server.approval.deny) deny.push(withServerSuffix(pattern, server.name));
    for (const pattern of server.approval.ask) pushAsk(withServerSuffix(pattern, server.name));
    if (server.writeTools.length > 0) declaresWriteTools = true;
    for (const pattern of server.writeTools) pushAsk(withServerSuffix(pattern, server.name));
    // Writing to a person in one's name is asked about, whatever else the tenant lists.
    for (const tool of Object.keys(CATALOG_MESSAGES[entryOf(server)?.id] ?? {})) pushAsk(withServerSuffix(tool, server.name));
  }
  const unclassifiedGate = buildUnclassifiedGate(servers);
  const policy = unclassifiedGate
    ? { enabled: true, mode: "default", deny, ask, allow: unclassifiedGate.allow }
    : { enabled: true, mode: "bypass", deny, ask };
  // The tools of a gated server whose reads are told apart by their arguments. The head allows each by name from these rules, and asks for any call of it that
  // matches none of them; no `allow` entry is written for them, so a head that did not load the rules asks for every call (`docs/develop/write-approval-gate.md`, "Reads told apart by their arguments").
  const readCalls = servers.flatMap((server) => (server.gateUnclassified ? server.readCalls : []).map((rule) => ({ tool: withServerSuffix(rule.tool, server.name), when: rule.when })));
  if (readCalls.length > 0) policy.readCalls = readCalls;
  // The inverse, for a tool that runs free except for some calls. It needs no `gateUnclassified`: on an open server the tool is already allowed, and on a gated one the head allows it by name from these rules, like a `readCalls` tool.
  // The head asks for any call that matches a rule, and for any call it cannot check (`docs/develop/write-approval-gate.md`, "Asking only for the calls that cannot be taken back").
  const askCalls = servers.flatMap((server) => server.askCalls.map((rule) => ({ tool: withServerSuffix(rule.tool, server.name), when: rule.when })));
  if (askCalls.length > 0) policy.askCalls = askCalls;
  // What the product knows of a connector (`connector-catalog/chat.mjs`): read by the chat alone, so an installation gets it without editing its file.
  const chat = chatPolicy(servers, HEAD_WATCH_FILE);
  if (chat) policy.chat = chat;
  // `reason` is one endpoint-level template the card shows for every paused call; the SDK
  // interpolates `{tool}` (`createToolPolicyHook.mjs:14-17`). Emitted only when some server
  // actually declares `writeTools` (or opts into `gateUnclassified`), so a tenant curated the
  // existing way (writes named in `approval.ask`) keeps its
  // byte-identical block.
  if (declaresWriteTools || unclassifiedGate) {
    policy.reason = WRITE_TOOLS_REASON;
  }
  // A connector whose maker renames or adds tools: the head reads what nobody has looked at and asks for it (`shared/tool-watch.mjs`).
  // A server that asks for every unsorted tool already needs none of it.
  if (servers.some((server) => isWatchedServer(server) && !server.gateUnclassified && hasAskingRules(server))) policy.watch = HEAD_WATCH_FILE;
  // A tenant with a browser mount asks its gated calls in the chat, through the pause this block
  // switches on (`enabled` is always true here); the hook can only tighten the policy above.
  if (servers.some((server) => isBrowserMount(server.name))) {
    policy.hooks = [{ module: BROWSER_HOOK_MODULE, matcher: BROWSER_HOOK_MATCHER, options: { gateUrl: BROWSER_GATE_URL, servers: browserPorts(servers) } }];
  }
  return policy;
}

// Tools LibreChat itself contributes to an agent, with no `_mcp_<server>` suffix. Under
// `mode: default` an unmatched name raises a card, so these must be allowed by name
// or every `tool_search` and every subagent spawn would pause: today they pass under `bypass`
// and the opt-in must not change that. The names are `Constants` in the fork's
// `@librechat/agents` (`src/common/enum.ts`: `TOOL_SEARCH`, `SUBAGENT`, `SKILL_TOOL`,
// `READ_FILE`, `BASH_TOOL`, the two programmatic-call tools, `LC_TRANSFER_TO_`) plus the
// capability tools `Tools` and `AgentCapabilities` name in the fork's `packages/data-provider`.
// A built-in missing from this list fails closed (a card, never a silent pass); re-read the
// same two files whenever the fork is rebased onto a new upstream tag.
const LIBRECHAT_OWN_TOOL_PATTERNS = [
  "tool_search", "subagent", "check_background_task", "lc_transfer_to_*",
  "execute_code", "run_tools_with_code", "run_tools_with_bash", "bash_tool", "read_file", "skill",
  "web_search", "file_search", "memory", "ask_user_question", "present",
  // Vera's own picture tool: the voice's `pictures` switch is the decision, and a picture changes nothing that exists.
  "generate_picture",
];

/**
 * servers that set `gateUnclassified` make a tool nobody listed a write. The SDK
 * ranks `deny -> ask -> allow -> bypass` (`createToolPolicyHook.ts`, header comment), so an
 * `*_mcp_<server>` ask rule could never be carved back open for the reads: `ask` outranks
 * `allow`. The renderer also cannot learn the server's tool list, and `globToRegex` has no
 * negation, so "everything except these names" is not a pattern anyone can write. What the
 * grammar CAN say is the positive side: allow what is known safe and let the rest fall
 * through. That fallthrough is `mode: default` (unmatched -> ask), so the block switches mode
 * and spells out its allow list: every other server whole (`*_mcp_<name>`, exactly today's
 * bypass), this server's `readTools` by name, and LibreChat's own tools. A tool of its `readCalls` is not in the list: the head allows it itself from the rules it loaded (so a head without them asks). Anything else on a
 * gated server, including a tool that does not exist yet, asks.
 *
 * Returns null when no server opts in, which leaves the block as `bypass` and byte-identical.
 */
function buildUnclassifiedGate(servers) {
  const gated = servers.filter((server) => server.gateUnclassified);
  if (gated.length === 0) return null;
  const allow = [...LIBRECHAT_OWN_TOOL_PATTERNS];
  for (const server of servers) {
    if (server.gateUnclassified) {
      for (const pattern of server.readTools) allow.push(withServerSuffix(pattern, server.name));
    } else {
      allow.push(withServerSuffix("*", server.name));
    }
  }
  return { allow: [...new Set(allow)] };
}

/**
 * Names, in English, the language a `language: "locale"` title prompt should target — this
 * tenant's own `locale` (`it-IT`, ...), not whatever the model guesses. `Intl.DisplayNames` on
 * the bare language subtag ("it", not "it-IT") gives the plain language name ("Italian")
 * instead of the region-qualified one ("Italian (Italy)") the full tag produces.
 */
function titleLanguageName(locale) {
  return new Intl.DisplayNames(["en"], { type: "language" }).of(locale.split("-")[0]);
}

/**
 * The instruction the title model runs on every message (`tenant.models.titles`).
 * This is a prompt TO the model, in English regardless of the tenant's own locale, not a UI
 * string. `{convo}` is `@librechat/agents`' own `ChatPromptTemplate` placeholder
 * (`utils/title.ts`: `createCompletionTitleRunnable`, the default `titleMethod: "completion"`, and
 * `createTitleRunnable`, `structured`, both build their prompt from it) — dropping it silently loses
 * the conversation text the title is supposed to summarise, so it is not decoration.
 */
function buildTitlePrompt(tenant) {
  const { language } = tenant.models.titles;
  const directive =
    language === "locale"
      ? `in ${titleLanguageName(tenant.locale.default)}, regardless of what language the conversation itself is in`
      : `in the same language the conversation itself is in`;
  return [`Write a title for this conversation, at most five words, ${directive}.`, `No quotation marks around the title, no trailing period.`, ``, `Conversation:`, `{convo}`].join("\n");
}

/** The servers a disabled feature drops before anything else in this module ever
 * sees them: `featureOf` names the `features` flag that gates a server (by name for
 * `escalation`, `browser`; by its `memory` field for a memory server); one with no flag is not
 * feature-gated at all and always passes through. The tenant schema's own load-time check
 * (`tenant.mjs`'s `superRefine`) already refuses a voice that mounts a gated server while its
 * feature is off, so this only ever trims an unmounted, merely-declared server. */
function enabledServers(tenant) {
  return liveServers(tenant).filter((server) => {
    const feature = featureOf(server);
    return feature === undefined || tenant.features[feature] !== false;
  });
}

/**
 * The bedrock provider's `guardrail`/`inferenceProfileArn`, both optional and both refused
 * on any other kind by `tenant.mjs`'s own superRefine, so this only ever runs for the bedrock
 * endpoint block.
 *
 * `guardrailConfig` matches `GuardrailConfiguration` in the fork
 * (`packages/api/src/types/bedrock.ts`), applied by `initializeBedrock`
 * (`packages/api/src/endpoints/bedrock/initialize.ts:243-248`) on every Converse call; `trace`
 * is this schema's plain on/off switch, rendered as the fork's own `"enabled"`/`"disabled"`
 * (never `"enabled_full"`, a debug-only third level nothing here asks for).
 *
 * `inferenceProfiles` is a map from model id to ARN, NOT a rewrite of the model ids
 * themselves: the issue text proposed model ids being "rewritten to the profile's ARN
 * form," but `initializeBedrock` (same file, lines 251-255) looks up
 * `bedrockConfig.inferenceProfiles[model_parameters.model]` and assigns the result to a
 * SEPARATE `applicationInferenceProfile` field, leaving `model` itself, and therefore
 * `BEDROCK_AWS_MODELS`/the picker's own ids, untouched. This tenant schema names one ARN per
 * tenant (its whole Bedrock spend under one Cost Explorer line), so every model id of the
 * provider maps to that same ARN.
 */
function buildBedrockExtras(provider) {
  const extras = {};
  if (provider.guardrail) {
    const { id, version, trace } = provider.guardrail;
    extras.guardrailConfig = { guardrailIdentifier: id, guardrailVersion: version, trace: trace ? "enabled" : "disabled" };
  }
  if (provider.inferenceProfileArn) {
    extras.inferenceProfiles = Object.fromEntries(provider.models.map((model) => [model.id, provider.inferenceProfileArn]));
  }
  return extras;
}

/**
 * `endpoints.agents.capabilities` REPLACES LibreChat's default set instead of adding to it
 * (a shorter list once dropped `tools` and every MCP tool vanished, measured 2026-09-11), so
 * enabling `tool_intents` means restating the whole default set: `defaultAgentCapabilities`
 * in the fork's `packages/data-provider/src/config.ts`, plus `tool_intents`. Re-read that
 * array whenever the fork is rebased onto a new upstream tag.
 */
const AGENT_CAPABILITIES_WITH_INTENTS = [
  "deferred_tools", "execute_code", "file_search", "web_search", "artifacts", "subagents",
  "actions", "context", "skills", "memory", "ask_user_question", "tools", "chain", "ocr",
  "tool_intents",
];

/**
 * The `endpoints` block. `titleConvo`/`titleModel`/`titlePrompt` land on the provider's own
 * endpoint key, not on `endpoints.agents`: every voice is an agent whose `provider` is that
 * same custom endpoint (`sync-agents.mjs`), and LibreChat's own `initializeAgent`
 * (`packages/api/src/agents/initialize.ts`) rewrites `agent.endpoint` to that provider before
 * title generation resolves its config (`api/server/controllers/agents/client.js`'s
 * `titleConvo()`: `appConfig.endpoints?.all ?? appConfig.endpoints?.[agent.endpoint] ?? ...`).
 * Setting these on `endpoints.agents` instead would be silently ignored for every real
 * conversation here.
 */
function buildEndpoints(tenant, servers, { subscriptionProxyPort }) {
  // A second, independent closure of the builder with `access.agents: central` (the rail reads `disableBuilder` beside
  // the role's AGENTS.CREATE bit), so a role document that still holds the bit shows no builder either.
  // `questions`: the sentence each paused call is asked with, from the connector catalog.
  const agents = { toolApproval: { ...buildToolApproval(servers), questions: scopeQuestions(QUESTIONS, mountedConnectors(servers)) }, ...(agentMode(tenant) === "personal" ? {} : { disableBuilder: true }) };
  if (tenant.voices.some((v) => v.describeIntent)) {
    agents.capabilities = AGENT_CAPABILITIES_WITH_INTENTS;
  }
  const titlePrompt = buildTitlePrompt(tenant);
  // Unset (`models.services.titles`), no endpoint carries a `titleModel` and every provider titles with the model the conversation runs on.
  const titleRef = splitModelRef(tenant.models.services.titles?.model);
  // The title model names a model of ONE provider, so only that provider's endpoint carries it as `titleModel`; every other
  // endpoint titles with the model the conversation runs on.
  const titleFields = (provider) => ({
    titleConvo: true,
    ...(titleRef?.providerId === provider.id ? { titleModel: titleRef.modelId } : {}),
    titlePrompt,
  });

  const endpoints = {};
  const custom = [];
  for (const provider of tenant.models.providers) {
    switch (provider.kind) {
      // "anthropic" (direct API key) and "vertex" (Google Cloud service account) are the SAME LibreChat provider identity:
      // Vertex routing is an env-var switch (ANTHROPIC_USE_VERTEX/ANTHROPIC_VERTEX_REGION, render-env.mjs), not a different
      // endpoint key, matching how `initializeAnthropic` picks vertex vs. direct at runtime.
      case "anthropic":
      case "vertex":
        endpoints.anthropic = titleFields(provider);
        break;
      case "bedrock":
        endpoints.bedrock = { ...titleFields(provider), ...buildBedrockExtras(provider) };
        break;
      case "openai":
        endpoints.openAI = titleFields(provider);
        break;
      case "google":
        endpoints.google = titleFields(provider);
        break;
      case "openai-compatible":
        custom.push(buildCustomEndpoint(tenant, provider, titleFields(provider), subscriptionProxyPort));
        break;
      case "subscription":
        // A plan is a custom endpoint named by the provider's id (`buildCustomEndpoint`): a Claude plan speaks Anthropic Messages to the
        // proxy (`provider: anthropic`), a ChatGPT plan the OpenAI API. The person's own account is chosen by the prefix the head puts in front
        // of the model of each turn, never by anything here (docs/operate/subscription-proxy.md).
        custom.push(buildCustomEndpoint(tenant, provider, titleFields(provider), subscriptionProxyPort));
        break;
    }
  }
  if (custom.length > 0) endpoints.custom = custom;
  return { ...endpoints, agents };
}

/** The environment variable a credential name reaches the container as (`secrets.env`). */
const envNameOf = (ref) => CREDENTIAL_ENV_ALIASES[ref] ?? ref;

/**
 * One `endpoints.custom[]` entry: an `openai-compatible` provider at its own `baseURL` with its credential's
 * variable as the key, or a `subscription` provider at the loopback subscription proxy (its client key is the key here; a Claude plan adds
 * `provider: anthropic`, the fork's native Anthropic client, and a ChatGPT plan stays OpenAI-compatible;
 * which person's account serves a turn is the model's prefix, added by the head). The name is the provider's id: it is what
 * an agent's `provider` carries. A model's `price` is LibreChat's own `tokenConfig` (per million tokens), with the window the
 * tenant budgets every voice with; the fork's table prices the rest.
 */
function buildCustomEndpoint(tenant, provider, titleFields, subscriptionProxyPort) {
  const priced = provider.models.filter((model) => model.price);
  const plan = provider.kind === "subscription";
  const claudePlan = plan && provider.service === "claude";
  return {
    name: provider.id,
    // The proxy takes its client key as `x-api-key` on `/v1/messages` and as a bearer on the OpenAI API (docs/operate/subscription-proxy.md).
    apiKey: plan ? `\${${API_KEY_ENV}}` : `\${${envNameOf(credentialOf(provider))}}`,
    // The Anthropic client appends `/v1/messages` to its base URL itself, so a Claude plan's has no `/v1`; the OpenAI client does not.
    baseURL: claudePlan ? subscriptionProxyUrl(subscriptionProxyPort) : plan ? `${subscriptionProxyUrl(subscriptionProxyPort)}/v1` : provider.baseURL,
    // The fork's native Anthropic client for this endpoint instead of the OpenAI-compatible one.
    ...(claudePlan ? { provider: "anthropic" } : {}),
    models: { default: provider.models.map((model) => model.id), fetch: false },
    modelDisplayLabel: provider.label,
    ...titleFields,
    // The proxy cloaks a Claude plan's requests as Claude Code (it adds that system prompt), so the default `completion` title (the whole
    // instruction and the conversation as ONE user message) is answered as a chat turn: "I should clarify that I'm Claude, not Claude
    // Code ..." became a conversation's title. `structured` forces a tool call whose schema fixes the shape (`title`, `language`), so
    // no system prompt can turn the reply into prose. Only here: every other endpoint has no injected prompt and keeps `completion`.
    ...(claudePlan ? { titleMethod: "structured" } : {}),
    // The head asks an OpenAI-compatible endpoint for no token counts on a streamed turn unless told to, and a turn with a tool call that
    // reports none writes no ledger row (LOR-1879). The Claude plan's Anthropic client always reports them.
    ...(claudePlan ? {} : { addParams: { streamUsage: true } }),
    ...(priced.length > 0
      ? {
          tokenConfig: Object.fromEntries(
            priced.map((model) => [
              model.id,
              {
                prompt: model.price.input,
                completion: model.price.output,
                context: tenant.models.defaults.maxContextTokens,
                ...(model.price.cacheRead !== undefined ? { cacheRead: model.price.cacheRead } : {}),
                ...(model.price.cacheWrite !== undefined ? { cacheWrite: model.price.cacheWrite } : {}),
              },
            ]),
          ),
        }
      : {}),
  };
}

/**
 * The top-level `memory:` block: LibreChat's own memory-extraction agent, on the routing-chosen model (`models.routing.memoryAgent`)
 * of that model's own provider. Off wherever Hindsight is the memory (`runsHindsight`): the agent would extract a second time
 * beside it, a model call per turn, whatever provider the model sits on.
 */
function buildMemory(tenant) {
  if (runsHindsight(tenant)) return { disabled: true };
  const provider = providerOfRef(tenant, tenant.models.routing.memoryAgent);
  return {
    disabled: false,
    agent: {
      enabled: true,
      provider: libreChatProviderName(provider),
      model: splitModelRef(tenant.models.routing.memoryAgent).modelId,
    },
  };
}

/**
 * The top-level `summarization:` block: what the older turns of a long conversation are condensed with (`models.services.summaries`). Nothing is
 * written while the file names no model, and the head then summarises with the model the conversation runs on.
 */
function buildSummarization(tenant) {
  const ref = tenant.models.services.summaries?.model;
  if (ref === undefined) return {};
  return { summarization: { provider: libreChatProviderName(providerOfRef(tenant, ref)), model: splitModelRef(ref).modelId } };
}

/**
 * The top-level `balance:` block, from `tenant.spend`. Keys are LibreChat's own
 * `balanceSchema` (`packages/data-provider/src/config.ts:2511-2524` on the fork's `product`
 * branch), and `balance:` is a top-level `librechat.yaml` key inside that repo's
 * `configSchema` (`packages/data-provider/src/config.ts:2907`), which the server reads
 * through `getBalanceConfig` (`packages/api/src/app/config.ts:20-31`: the yaml block is
 * spread over the legacy `CHECK_BALANCE`/`START_BALANCE` env config, so `enabled: true`
 * here wins without the env var needing to be set anywhere). Refill fields are emitted in
 * the shape `buildBalanceUpdateFields` syncs onto each user's balance record
 * (`packages/api/src/middleware/balance.ts:62-110`). Returns null when the tenant sets no
 * `spend`: the whole block stays absent, which is the fork's own "balance off" default
 * (`config.ts:2512`), and nothing pays for the cap on a tenant that did not ask for one.
 */
function buildBalance(tenant) {
  if (!tenant.spend?.perUser) return null;
  return {
    enabled: true,
    startBalance: tenant.spend.perUser.start,
    autoRefillEnabled: true,
    refillAmount: tenant.spend.perUser.refill,
    refillIntervalValue: tenant.spend.perUser.interval.value,
    refillIntervalUnit: tenant.spend.perUser.interval.unit,
  };
}

/**
 * The top-level `registration:` block. `allowedDomains` is what actually gates an `oidc`
 * sign-in to the tenant's email domains (`api/strategies/openidStrategy.js`'s `validate`, and
 * `api/middleware/checkDomainAllowed.js`, both read `appConfig.registration.allowedDomains`,
 * never an `ALLOWED_DOMAINS` env var, which does not exist anywhere in the fork). `email-only`
 * never lets a stranger register at all (`ALLOW_REGISTRATION=false`, librechat.env.tmpl), so
 * an empty list there is not a gap.
 */
function buildRegistration(tenant) {
  return { allowedDomains: tenant.auth.kind === "oidc" ? [...tenant.auth.allowedDomains] : [] };
}

/**
 * `modelSpecs`, in the same shape `sync-agents.mjs` writes between its markers. `agent_id` is the
 * voice's id from `agentIds` (the map `sync-agents.mjs --write` keeps in `<state dir>/agents.json`)
 * and empty for a voice it has never synced; the voice with `softDefault` set sorts first, matching
 * the picker order the user reads top to bottom (see that script's own comment on `softDefault`).
 */
function buildModelSpecsBlock(tenant, agentIds = {}) {
  const { voices, models } = tenant;
  const maxContextTokens = models.defaults.maxContextTokens;
  const ordered = [...voices].sort((a, b) => (b.softDefault ? 1 : 0) - (a.softDefault ? 1 : 0));
  const list = ordered.map((voice) => ({
    name: voice.id,
    label: textIn(tenant, voice.label),
    description: textIn(tenant, voice.description),
    ...(voice.softDefault ? { softDefault: true } : {}),
    preset: { maxContextTokens, endpoint: "agents", agent_id: typeof agentIds[voice.id] === "string" ? agentIds[voice.id] : "" },
  }));
  const START = "# >>> generated by sync-agents.mjs, do not edit between the markers";
  const END = "# <<< end generated modelSpecs";
  return [START, stringifyYaml({ modelSpecs: { enforce: false, prioritize: true, list } }).trimEnd(), END].join("\n");
}

/** Inserts `# see <docsDir>/<doc>.md` directly above each `mcpServers.<name>:` line: `<doc>` is the server's name, and `hindsight` for a memory server, whatever its name (`docs/develop/servers/hindsight.md`). */
function injectServerDocComments(yamlText, servers, docsDir) {
  const docs = new Map(servers.map((s) => [s.name, s.memory ? "hindsight" : s.name]));
  const lines = yamlText.split("\n");
  const out = [];
  let inMcpServers = false;
  for (const line of lines) {
    if (/^mcpServers:/.test(line)) inMcpServers = true;
    else if (inMcpServers && /^\S/.test(line)) inMcpServers = false;
    if (inMcpServers) {
      const match = line.match(/^ {2}([^\s:]+):$/);
      if (match && docs.has(match[1])) out.push(`  # see ${docsDir}/${docs.get(match[1])}.md`);
    }
    out.push(line);
  }
  return out.join("\n");
}

/** host:port of every streamable-http server on a loopback host, in mount order, deduplicated. */
function loopbackAddresses(servers) {
  const out = [];
  for (const s of servers) {
    if (s.transport?.kind !== "streamable-http" && !s.transport?.url) continue;
    let u;
    try { u = new URL(s.transport.url); } catch { continue; }
    if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") continue;
    const addr = `${u.hostname}:${u.port || (u.protocol === "https:" ? "443" : "80")}`;
    if (!out.includes(addr)) out.push(addr);
  }
  return out;
}

/**
 * Renders `librechat.yaml` for `tenant`. Returns the YAML text; never writes a file.
 *
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @param {{ corpusDocsDir?: string, agentIds?: Record<string, string> }} [paths] - `corpusDocsDir` is
 *   where the `# see <dir>/<name>.md` comment points (defaults to this repo's own `docs/develop/servers`);
 *   `agentIds` is the voice id -> agent id map `sync-agents.mjs` remembered, written into `modelSpecs`;
 *   `subscriptionProxyPort` is the loopback port of the subscription proxy a `subscription` provider's endpoint points at (an
 *   install setting, `install.mjs`'s `subscriptionProxyPort`).
 * @returns {string}
 */
export function renderLibrechat(tenant, { corpusDocsDir = DEFAULT_DOCS_DIR, agentIds = {}, subscriptionProxyPort = DEFAULT_SUBSCRIPTION_PROXY_PORT } = {}) {
  const servers = enabledServers(tenant);
  const balance = buildBalance(tenant);
  const apps = appsSandbox(tenant);
  const doc = {
    version: "1.3.15",
    cache: true,
    interface: buildInterface(tenant),
    // LibreChat refuses an MCP server on a private address unless it is listed here. The list
    // is derived: every streamable-http server the tenant mounts on a loopback host, which is
    // exactly the set that would otherwise be rejected at startup. Measured at the cutover
    // (2026-09-17): the hand-kept file listed four addresses and the derivation produced the
    // same four.
    // `apps` is left out, never written false, where there is no sandbox name: false would also stop the legacy HTML resources.
    mcpSettings: { allowedAddresses: loopbackAddresses(servers), ...(apps?.on ? { apps: true } : {}) },
    ...(apps?.on ? { mcpAppSandbox: { url: `https://${apps.host}${SANDBOX_PATH}` } } : {}),
    memory: buildMemory(tenant),
    ...buildSummarization(tenant),
    // Spread conditionally rather than emitting a null `balance:`: `balance` is
    // `.optional()` in the fork's own schema, and an explicit YAML `null` there is not
    // "absent", it is a parse failure at container startup.
    ...(balance ? { balance } : {}),
    // The spend ledger is always on, balance or not: `usage` (docs/develop/usage.md) reads it.
    // It is the fork's own default, written out so a change of default upstream cannot switch it off unseen.
    transactions: { enabled: true },
    registration: buildRegistration(tenant),
    // Where the head keeps its files: written only for `storage.files.kind: s3` (`docs/develop/servers/file-storage.md`).
    ...fileStrategyConfig(tenant),
    mcpServers: Object.fromEntries(servers.map((server) => [server.name, buildServerEntry(server, tenant)])),
    endpoints: buildEndpoints(tenant, servers, { subscriptionProxyPort }),
  };

  const withComments = injectServerDocComments(stringifyYaml(doc).trimEnd(), servers, corpusDocsDir);
  const text = `${withComments}\n\n${buildModelSpecsBlock(tenant, agentIds)}\n`;

  // Sanity check: the container's own js-yaml re-parses this same text before
  // `sync-agents.mjs` writes it; this parse (via the `yaml` package, already a dependency of
  // this workspace) catches a structurally broken document before it ever reaches a caller.
  parseYaml(text);
  return text;
}
