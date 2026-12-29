#!/usr/bin/env node
// Renders the container's env file and its secrets from a tenant.
//
// Two outputs, deliberately kept apart:
//   - `renderEnv` is a pure function: template text in, rendered text out. It never touches
//     disk beyond reading the template, and it carries no credential value, only tenant-level
//     config (title, domain, auth toggles, the providers' model lists).
//   - `renderSecrets` is the one place a credential value is ever read. It writes directly to
//     `secrets.env` (0600) and returns only the list of refs it wrote, never a value, so a
//     caller cannot accidentally log or forward what it resolved.
//
// Neither function shells out to docker, matching every other renderer here
// (`render-librechat.mjs`): deciding to restart anything is the CLI's
// call, not this module's.
import { rollbackHoldsOwnAgents } from "../install/update/way-back.mjs";
import { defaultStateDir } from "../secrets/browser-gate-key.mjs";
import { delegatedRuns } from "../providers/model-jobs.mjs";
import { randomBytes } from "node:crypto";
import { readFileSync, mkdirSync, writeFileSync, existsSync, chmodSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeClientLocale } from "./client-locales.mjs";
import { textIn, tenantTextsOf } from "./tenant-text.mjs";
import { renderOutsiderBase } from "./render-prompt.mjs";
import { faceConfigOf } from "../tenant/face-config.mjs";
import { appsSandbox } from "../tenant/apps-host.mjs";
import { DEFAULT_PLANNING_PORT, DEFAULT_SESSION_DAYS, MAIL_PASSWORD_REF, OIDC_SESSION_SECRET_REF, PLANNING_CREDENTIAL, SETTINGS_CREDENTIAL, CODE_REF_PREFIX, appCredentials, oidcIssuer, isProjectsService, loopbackServerPort } from "../tenant/tenant.mjs";
import { oidcButtonLabel } from "./oidc-label.mjs";
import { isBrowserMount } from "../../guard/gated-tools.mjs";
import { isOwnService } from "../tenant/service-servers.mjs";
import { isDatabaseConnector } from "../services/settings/machine-connectors.mjs";
import { ensureBrowserGateKey, BROWSER_GATE_KEY_ENV } from "../secrets/browser-gate-key.mjs";
import { ensureIdentityKey, ensureIdentityKeys, IDENTITY_KEY_ENV } from "../secrets/identity-key.mjs";
import { NOTICE_KEYS_ENV, ensureNoticeKeys } from "../secrets/notice-key.mjs";
import { ensureMemoryGateKey, MEMORY_GATE_KEY_ENV } from "../services/memory-gate/gate-key.mjs";
import { CODE_KEY_ENV, ensureCodeKey } from "../services/code/key.mjs";
import { hindsightUrlFor } from "../services/memory-gate/hindsight-compose.mjs";
import { accessForHead } from "../tenant/access-export.mjs";
import { artifactsPortFor } from "../tenant/artifacts-config.mjs";
import { BROWSER_LIVE_PORT } from "../tenant/browser-live.mjs";
import { clientsDir as installClientsDir, subscriptionProxyPort } from "../tenant/install.mjs";
import { KIND_SPEC, credentialOf, rendersBuiltInAnthropic, modelChoices, modelProviderMap, nativeEndpoints, providerOfKind, serviceModelRef, splitModelRef, subscriptionProviders, effortParameters, supportsEffort } from "../providers/model-providers.mjs";
import { anyVoiceMakesPictures, pictureRoutes } from "../providers/picture-routes.mjs";
import { API_KEY_ENV, ensureProxyKeys, proxyConfig, subscriptionProxyUrl, sweepRefreshReceipts } from "../providers/subscription-proxy.mjs";
import { PEOPLE_SKILLS_MOUNT, TEAM_SKILLS_MOUNT, containerAdminSkillDirs, containerSkillDirs } from "../tenant/skill-trees.mjs";
import { credentialAad, readCredential } from "../secrets/vault.mjs";
import { BEDROCK_CONFIG_PATH, BEDROCK_PROFILE, bedrockCredentialRef } from "../secrets/bedrock-credentials.mjs";
import { FILES_ACCESS_KEY_ENV, FILES_CREDENTIAL_REFS, FILES_SECRET_KEY_ENV, fileStorageOf, azureStorageOf } from "../tenant/file-storage.mjs";
import { BANK_PLACEHOLDER, groupBank, groupServer, personalServer } from "../tenant/memory-bank.mjs";
import { helperParent } from "../tenant/helpers.mjs";
import { erasureTargets, exportTargets } from "../erasure/registry.mjs";
import { lendingVoice, reachingVoice } from "../tenant/own-voice.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_TEMPLATE_PATH = resolve(HERE, "..", "..", "deploy", "compose", "librechat.env.tmpl");

const PLACEHOLDERS = /\{\{(\w+)\}\}/g;

// `offline_access` is what makes Entra hand out a refresh token, which token reuse renews with.
const ENTRA_SCOPE = "openid profile email offline_access";
/** In `secrets.env` since identities are signed with a key pair; a render over a file without it is the update to them. */
const IDENTITY_SCHEME_LINE = "VERA_IDENTITY_SCHEME=2";

// Marks a block the template only wants under one condition: a `features` flag being on
// (e.g. `budgetGuard`) or one of the synthetic flags `blockFlags` below computes from
// `tenant.models.providers`/`tenant.auth.kind` (e.g. `endpointBedrock`,
// `authOidc`). A block whose flag is off is dropped, markers and all, before generic
// `{{token}}` substitution ever runs, so an unmatched marker never reaches a caller as a
// literal `{{#if ...}}` line.
const CONDITIONAL_BLOCK = /^# \{\{#if (\w+)\}\}\n([\s\S]*?)^# \{\{\/if\}\}\n?/gm;

function stripConditionalBlocks(content, flags) {
  return content.replace(CONDITIONAL_BLOCK, (_match, flag, body) => (flags[flag] ? body : ""));
}

/**
 * Hindsight's own origin, where the memory page reads. The tenant's memory servers point at the memory gate
 * (port 8333, `src/services/memory-gate`), which refuses what the page needs (listing a bank's rows is not an MCP tool), so the page
 * goes to Hindsight directly, with the real key, on a GET only. The address is the one the gate itself forwards to:
 * `MEMORY_GATE_HINDSIGHT_URL` (the gate's environment, `src/services/memory-gate/server.mjs`), else the install's own Hindsight service
 *: `hindsightUrlFor`.
 */
export function hindsightOrigin(env = process.env) {
  return new URL(hindsightUrlFor(env)).origin;
}

/** A memory server the page can read: HTTP, with a bearer `Authorization` credential (the only way the fork's route authenticates). */
function readableByPage(server) {
  if (!server || server.transport.kind !== "streamable-http" || server.auth.kind !== "header") return false;
  return server.auth.header.toLowerCase() === "authorization" && server.auth.scheme.toLowerCase() === "bearer";
}

/**
 * The personal archive the head's memory page is bound to, or `null` when the tenant has none to show: the
 * tenant's primary personal memory server (`memory: personal`, gated by `features.memory`). The URL is Hindsight's own
 * bank path with the placeholder the head fills with the signed-in person's bank, by configuration and never by anything
 * the browser sends. `ref` is the credential the server's own header names, which is Hindsight's key.
 *
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @returns {{ url: string, ref: string } | null}
 */
export function memoryBank(tenant, env = process.env) {
  if (!tenant.features.memory) return null;
  // The page's bank is the signed-in person's own (the head fills the placeholder), so a shared domain login never shows one
  // person's archive to another.
  const server = personalServer(tenant);
  if (!readableByPage(server)) return null;
  return { url: `${hindsightOrigin(env)}/v1/default/banks/${BANK_PLACEHOLDER}`, ref: server.auth.ref };
}

/**
 * Where the memory page reads and starts the cleanup of the signed-in person's archive: the memory gate's `/cleanup/<bank>`, on the origin the
 * tenant's primary personal memory server names (the gate), with the placeholder the head fills. The head presents `MEMORY_GATE_KEY`, as its memory mounts do.
 * `null` exactly when `memoryBank` is.
 */
export function memoryCleanupUrl(tenant, env = process.env) {
  if (!memoryBank(tenant, env)) return null;
  return `${new URL(personalServer(tenant).transport.url).origin}/cleanup/${BANK_PLACEHOLDER}`;
}

/**
 * The memory gate's origin, for what the head asks of it with `MEMORY_GATE_KEY`: the memory page's themes, questions and pause, and the machine relay's memory calls. `null` exactly when `memoryBank` is.
 */
export function memoryGateUrl(tenant, env = process.env) {
  if (!memoryBank(tenant, env)) return null;
  return new URL(personalServer(tenant).transport.url).origin;
}

/**
 * The group archive the memory page shows beside the person's own, or `null` without a group memory server: one fixed
 * bank (`groupBank`), the same for everybody, on Hindsight's origin.
 *
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @returns {{ url: string, ref: string } | null}
 */
export function groupMemoryBank(tenant, env = process.env) {
  if (!tenant.features.memory) return null;
  const server = groupServer(tenant);
  if (!readableByPage(server)) return null;
  return { url: `${hindsightOrigin(env)}/v1/default/banks/${encodeURIComponent(groupBank(tenant))}`, ref: server.auth.ref };
}

/**
 * The boolean flags `{{#if flag}}` blocks in the template test, merging `tenant.features`
 * with one flag per provider kind the tenant declares and one for `auth.kind === "oidc"`. Every provider-specific env block (BEDROCK_AWS_*, ANTHROPIC_USE_VERTEX/ANTHROPIC_VERTEX_REGION, OPENAI_MODELS, OPENID_*) lives behind exactly
 * one of these, so a tenant that declares one provider never carries another provider's dead lines.
 */
function blockFlags(tenant) {
  return {
    apps: appsSandbox(tenant)?.on === true,
    ...tenant.features,
    // A hosted Vera only: the head is told the one connect service it may talk to.
    connectService: tenant.connect !== undefined,
    // ANTHROPIC_MODELS restricts the built-in "anthropic" provider's own catalog
    // (`getAnthropicModels`, `packages/api/src/endpoints/models.ts`), which direct
    // `anthropic` and `vertex` both route through (vertex is an env-var switch on that
    // same provider identity, not a separate one); bedrock reads `BEDROCK_AWS_MODELS` instead.
    anthropicProviderModels: anthropicIdentityProvider(tenant) !== undefined,
    anthropicBaseUrl: Boolean(anthropicIdentityProvider(tenant)?.baseURL),
    endpointBedrock: providerOfKind(tenant, "bedrock") !== undefined,
    // A bedrock provider with its own credential: the head calls Bedrock through a profile of short-lived credentials, never through a key of the environment.
    bedrockOwnCredential: bedrockCredentialRef(tenant) !== null,
    endpointVertex: providerOfKind(tenant, "vertex") !== undefined,
    endpointOpenai: providerOfKind(tenant, "openai") !== undefined,
    endpointGoogle: providerOfKind(tenant, "google") !== undefined,
    authOidc: tenant.auth.kind === "oidc",
    oidcEmailClaim: tenant.auth.kind === "oidc" && Boolean(oidcEmailClaim(tenant.auth)),
    authEntra: tenant.auth.kind === "oidc" && tenant.auth.provider === "entra",
    oidcRequiredGroup: tenant.auth.kind === "oidc" && Boolean(tenant.auth.requiredGroup),
    sharepoint: Boolean(tenant.documents?.sharepoint),
    // The account menu's Help/FAQ entry. A tenant-level value, not a `features`
    // boolean, but the same `{{#if}}` machinery: unset, the block (and its `HELP_AND_FAQ_URL`
    // line) is dropped and the fork's own `https://librechat.ai` default stands, which is
    // exactly what a whitelabel tenant is paying us to remove.
    helpUrl: Boolean(tenant.helpUrl),
    // The read-only memory page. Off for a tenant with no memory, and then
    // no variable reaches the head, which answers the page's route with 404.
    memoryBank: memoryBank(tenant) !== null,
    groupMemoryBank: groupMemoryBank(tenant) !== null,
    // A tenant that gives welcome, footer or a voice's text in several languages. Off
    // for a tenant that translates none of them, which then renders no extra line.
    tenantTexts: tenantTextsOf(tenant) !== undefined,
    // The root voice's face. Off for a tenant that turned `features.face` off, and then no variable reaches the head, which draws the mark.
    face: tenant.features.face === true,
    // Where a voice makes pictures the head is told its routes; with none switched on it offers no route at all.
    pictures: anyVoiceMakesPictures(tenant),
    // Texts in a person's name are written by their own model where one is named (the loader's default included).
    writer: serviceModelRef(tenant, "writing") !== undefined,
    // Payments and deletions are re-read before their card where a model is named for it (the loader's default included).
    secondRead: serviceModelRef(tenant, "secondRead") !== undefined,
    // A person's own agent is prepared from a sentence where a model is named for it (the loader's default included).
    agentDraft: serviceModelRef(tenant, "agentDraft") !== undefined,
    // Each voice another one hands work to, and the model such a run takes.
    delegatedModels: Object.keys(delegatedRuns(tenant)).length > 0,
    helperJobs: tenant.features?.browserHelper !== false || tenant.features?.readingHelper !== false || tenant.features?.desktop === true,
    timezone: tenant.locale.timezone !== undefined,
    mail: tenant.mail !== undefined,
    // The head loads deployment skills when there is any directory to load (the product's trees, the learned ones, or both).
    deploymentSkills: containerSkillDirs(tenant).length > 0,
    // The product skills the head gives to the owner and administrators alone.
    adminSkills: containerAdminSkillDirs(tenant).length > 0,
    // Each person's library (the skills service's `people/` directory) is read by the head with the skills feature, and only then.
    skillsLibrary: Boolean(tenant.features?.skills),
    // The head asks the projects service for a project's pages, and offers them on its project pages, with the feature only.
    projectPages: Boolean(tenant.features?.projects),
    // Agents of one's own, except where a rollback would go back to a release that switches their schedules off (`install/update/way-back.mjs`).
    ownAgents: rollbackHoldsOwnAgents(process.env.VERA_STATE || defaultStateDir(tenant.id)) === null,
    // Which voice each of the head's agents is (`TENANT_VOICE_AGENTS`): a library skill reaches the voices it names, and a call to the workspace service
    // (its MCP mount and the file a `fileRefs` argument hands to another tool) is signed with the voice whose tool makes it.
    voiceAgents: Boolean(tenant.features?.skills || tenant.features?.workspace || tenant.features?.projects || tenant.features?.planning),
    // The head asks the planning service for a project's and a chat's plans, and takes from it the turn a plan goes on with.
    plans: Boolean(tenant.features?.planning),
    // Who may open Settings is read from the file on every installation, so the head is told the owner and the roles
    // whenever the tenant has an `access` block (always, after the schema's defaults).
    headAccess: accessForHead(tenant) !== null,
    // The head's files go to a bucket (`storage.files.kind: s3`), at an address of its own and addressed by path where the store needs it.
    fileStorage: fileStorageOf(tenant) !== null,
    fileStorageEndpoint: Boolean(fileStorageOf(tenant)?.endpoint),
    fileStoragePathStyle: fileStorageOf(tenant)?.forcePathStyle === true,
    azureStorage: azureStorageOf(tenant) !== null,
    azureAccount: Boolean(azureStorageOf(tenant)?.account),
  };
}

/** The provider that renders LibreChat's built-in `anthropic` endpoint (the gateway, a direct key or Vertex), if the tenant has one. A plan is a custom endpoint in librechat.yaml and sets no env. */
const anthropicIdentityProvider = (tenant) => tenant.models.providers.find(rendersBuiltInAnthropic);

/** The comma-separated model ids of `provider`, or "" when there is none (the block that reads it is then dropped). */
const modelIdsOf = (provider) => provider?.models.map((model) => model.id).join(",") ?? "";

/**
 * `TENANT_MODEL_PROVIDERS`: `modelProviderMap` (keyed by LibreChat endpoint, then model id) as one JSON object in single quotes, which compose reads literally
 * (an apostrophe is its `\u0027`, like `TENANT_TEXTS`).
 */
const modelProvidersValue = (tenant) => `'${JSON.stringify(modelProviderMap(tenant)).replaceAll("'", "\\u0027")}'`;

/** `TENANT_FACE`: the voices' faces for the head (`face-config.mjs`), one JSON object in single quotes like `TENANT_TEXTS`. */
function faceValue(tenant) {
  const face = faceConfigOf(tenant);
  return face === undefined ? "" : `'${JSON.stringify(face).replaceAll("'", "\\u0027")}'`;
}

/**
 * `TENANT_OUTSIDE`: what the head is told about letting apps in (`features.outside`, docs/develop/outside-doors.md): the longest access,
 * the most each function may be opened to, and the connectors and voices of the installation with their names. A person's own
 * connectors are in `TENANT_ACCESS`'s `serverOwners`; `never` names the servers no app is offered, anybody's own included (the
 * installation's services, the browsers, the databases). One JSON object in single quotes like `TENANT_TEXTS`.
 */
function outsideValue(tenant) {
  const { maxDays, keysWithoutEnd, ...functions } = tenant.outside;
  const never = (server) => isOwnService(server) || isProjectsService(server) || isDatabaseConnector(server);
  const value = {
    maxDays,
    keysWithoutEnd,
    functions,
    connectors: tenant.servers
      // Not a person's (those are listed per person) and not one no app is ever offered.
      .filter((server) => server.owner === undefined && !never(server))
      .map((server) => ({ name: server.name, title: textIn(tenant, server.title) ?? server.name, max: server.outside })),
    voices: tenant.voices.filter((voice) => voice.owner === undefined).map((voice) => ({ id: voice.id, name: textIn(tenant, voice.label), max: voice.outside })),
    never: tenant.servers.filter(never).map((server) => server.name),
  };
  return `'${JSON.stringify(value).replaceAll("'", "\\u0027")}'`;
}

/** `TENANT_PICTURE_ROUTES`: `pictureRoutes` as one JSON array in single quotes like `TENANT_TEXTS`. */
const pictureRoutesValue = (tenant) => `'${JSON.stringify(pictureRoutes(tenant)).replaceAll("'", "\\u0027")}'`;

/** `TENANT_QUICK_PROMPTS`: the maximum, the model that writes the prompts and the tenant's fixed ones, as one JSON object in single quotes like `TENANT_TEXTS`. */
const quickPromptsValue = (tenant) => `'${JSON.stringify({ max: tenant.quickPrompts?.max ?? 4, model: serviceModelRef(tenant, "quickPrompts") ?? null, fallback: tenant.quickPrompts?.fallback ?? [] }).replaceAll("'", "\\u0027")}'`;

/**
 * `{ model }`, the model of `models.services.<job>`, for a job made inside a person's turn: it says the head runs it, and the Settings
 * service says on which model for that person. `TENANT_WRITER` (who writes the text that leaves in a person's name),
 * `TENANT_SECOND_READ` (who re-reads a payment or a deletion) and `TENANT_AGENT_DRAFT` (who prepares a person's own agent
 * from a sentence).
 */
const turnJobValue = (tenant, job) => `'${JSON.stringify({ model: serviceModelRef(tenant, job) }).replaceAll("'", "\\u0027")}'`;

/**
 * `TENANT_VOICE_AGENTS`: the voice each of the head's agents is, `{ "<agent id>": "<voice id>" }`, from the voice -> agent map
 * the agent sync keeps (`agents.json`). Only voices the tenant has, so a stale entry never names a voice that is gone; the head gives a
 * person's library skill to the agents whose voice it names.
 */
const voiceAgentsValue = (tenant, agentIds) => {
  const voices = new Set(tenant.voices.map((voice) => voice.id));
  const byAgent = {};
  for (const [id, agent] of Object.entries(agentIds ?? {})) {
    // A helper counts as its voice: its files land in the voice's folder, and the voice's library skills are its own.
    const voice = voices.has(id) ? id : helperParent(id, tenant.voices);
    if (voice !== undefined && typeof agent === "string" && agent) byAgent[agent] = voice;
  }
  return `'${JSON.stringify(byAgent).replaceAll("'", "\\u0027")}'`;
};

/** `TENANT_SYNCED_AGENTS`: every agent id the sync keeps (`agents.json`), removed voices' too, which the head never takes for a person's own. */
const syncedAgentsValue = (agentIds) =>
  `'${JSON.stringify(Object.values(agentIds ?? {}).filter((agent) => typeof agent === "string" && agent)).replaceAll("'", "\\u0027")}'`;

/** `TENANT_HELPER_JOBS`: `{ "<helper agent id>": "browser" | "reading" | "desktop" }`, the job of each helper agent, which the Settings service answers a model for. */
const helperJobsOf = (tenant, agentIds) =>
  Object.fromEntries(
    Object.entries(agentIds ?? {}).flatMap(([id, agent]) => {
      const parent = helperParent(id, tenant.voices);
      return parent !== undefined && typeof agent === "string" && agent ? [[agent, id.slice(parent.length + 1)]] : [];
    }),
  );

/** `TENANT_EFFORT_MODELS`: what `quick` and `deep` send to each model that has the setting, for a run the head moves to another model. */
const effortModelsValue = (tenant) => {
  const models = {};
  for (const provider of tenant.models.providers) {
    for (const model of provider.models) {
      if (supportsEffort(provider, model.id)) models[`${provider.id}/${model.id}`] = { quick: effortParameters(provider, model.id, "quick"), deep: effortParameters(provider, model.id, "deep") };
    }
  }
  return `'${JSON.stringify(models).replaceAll("'", "\\u0027")}'`;
};

/** `TENANT_SCHEDULE_JOB`: what a scheduled chat runs on when its schedule says nothing (`model`, `effort`). */
const scheduleJobValue = (tenant) => `'${JSON.stringify({ model: tenant.models.routing.schedules, effort: tenant.models.efforts?.schedules }).replaceAll("'", "\\u0027")}'`;

/** `TENANT_DELEGATED_MODELS`: `{ "<voice id>": "<provider id>/<model id>" }`, what each delegated voice runs on when another voice hands it work (`providers/model-jobs.mjs`). */
const delegatedModelsValue = (tenant) => `'${JSON.stringify(delegatedRuns(tenant)).replaceAll("'", "\\u0027")}'`;

/** `TENANT_MODEL_CHOICES`: `modelChoices` as one JSON array in single quotes, quoted like `TENANT_MODEL_PROVIDERS`. */
const modelChoicesValue = (tenant) => `'${JSON.stringify(modelChoices(tenant)).replaceAll("'", "\\u0027")}'`;

/**
 * `TENANT_TEXTS`: the tenant's translated text as one JSON object (`tenantTextsOf`), in
 * single quotes, which compose reads literally (no `$` interpolation, no escapes). JSON has no
 * escape for the one character a single-quoted value cannot hold, so an apostrophe is written as
 * its `\u0027` escape, which parses back to the same text.
 */
const MAX_TENANT_TEXTS_LENGTH = 64 * 1024;

function tenantTextsValue(tenant) {
  const texts = tenantTextsOf(tenant);
  if (texts === undefined) return "";
  const json = JSON.stringify(texts).replaceAll("'", "\\u0027");
  // Linux refuses to start a process whose single environment string passes 128 KiB (E2BIG), and
  // the fork ignores the variable above 256 KiB, so a size that cannot work fails here, at render.
  if (json.length > MAX_TENANT_TEXTS_LENGTH) {
    throw new Error(`render-env: the translated welcome, footer and agent texts are ${json.length} characters as TENANT_TEXTS, over the ${MAX_TENANT_TEXTS_LENGTH} the head can take`);
  }
  return `'${json}'`;
}

/** The workspace service's loopback origin (the `workspace` server's own address), or "" without `features.workspace`: the block that reads it is then dropped. */
function workspaceUrlOf(tenant) {
  const server = tenant.features.workspace ? tenant.servers.find((s) => s.name === "workspace") : undefined;
  return server?.transport.kind === "streamable-http" ? new URL(server.transport.url).origin : "";
}

/** The env-template values derived from a tenant; see `librechat.env.tmpl`'s `{{token}}`s. */
function templateValues(tenant, { agentIds = {} } = {}) {
  const emailOnly = tenant.auth.kind === "email-only";
  return {
    appTitle: textIn(tenant, tenant.brand.pwa.name),
    // `tenant.footer` reaches the container ONLY as this env var. The fork's
    // `interfaceSchema` has no `customFooter` key and strips one a rendered `librechat.yaml`
    // carries (verified against `product`: `interfaceSchema.parse({ customFooter: "x" })`
    // returns no such key), while `api/server/routes/config.js:127` and
    // `api/server/index.js:294` both read `process.env.CUSTOM_FOOTER`.
    footer: textIn(tenant, tenant.footer),
    // The head's own resource code for `tenant.locale.default` (`it-IT` -> `it`), the
    // one spelling the client resolves without a guess. The schema has already refused a tag the
    // head cannot show, so this is never undefined for a loaded tenant.
    defaultLocale: normalizeClientLocale(tenant.locale.default),
    // Only read inside the `timezone` block below, which renders only when the tenant names one.
    timezone: tenant.locale.timezone ?? "",
    domain: `https://${tenant.domain}`,
    // Only read inside the `apps` block.
    appsFrameAncestors: `https://${tenant.domain.replace(/\.$/, "")}`,
    // The head reads `REFRESH_TOKEN_EXPIRY` in milliseconds.
    refreshTokenExpiry: String((tenant.access.sessionDays ?? DEFAULT_SESSION_DAYS) * 24 * 60 * 60 * 1000),
    allowEmailLogin: String(emailOnly),
    allowPasskeyLogin: String(emailOnly && tenant.auth.passkeys === true),
    allowSocialLogin: String(!emailOnly),
    // SSO auto-provisions a new user on first sign-in (nobody signs up by hand for a
    // tenant with no email/password login at all); ALLOW_REGISTRATION stays false regardless,
    // since that gate is the direct email/password signup form, which company sign-in never shows.
    allowSocialRegistration: String(!emailOnly),
    // Only read inside the `authOidc` block.
    openidIssuer: tenant.auth.kind === "oidc" ? oidcIssuer(tenant.auth) : "",
    openidButtonLabel: tenant.auth.kind === "oidc" ? oidcButtonLabel(tenant) : "",
    openidEmailClaim: tenant.auth.kind === "oidc" ? oidcEmailClaim(tenant.auth) : "",
    openidScope: tenant.auth.kind === "oidc" && tenant.auth.provider === "entra" ? ENTRA_SCOPE : "openid profile email",
    openidRequiredGroup: tenant.auth.kind === "oidc" ? (tenant.auth.requiredGroup ?? "") : "",
    sharepointUrl: tenant.documents?.sharepoint?.url ?? "",
    anthropicModels: modelIdsOf(anthropicIdentityProvider(tenant)),
    anthropicBaseUrl: (anthropicIdentityProvider(tenant)?.baseURL ?? "").replace(/\/+$/, ""),
    bedrockAwsModels: modelIdsOf(providerOfKind(tenant, "bedrock")),
    bedrockRegion: providerOfKind(tenant, "bedrock")?.region ?? "",
    bedrockProfile: BEDROCK_PROFILE,
    bedrockConfigPath: BEDROCK_CONFIG_PATH,
    vertexRegion: providerOfKind(tenant, "vertex")?.region ?? "",
    openaiModels: modelIdsOf(providerOfKind(tenant, "openai")),
    googleModels: modelIdsOf(providerOfKind(tenant, "google")),
    // `agents` first, then the built-in endpoints the providers render, in provider order.
    endpointsOrder: ["agents", ...nativeEndpoints(tenant)].join(","),
    modelProviders: modelProvidersValue(tenant),
    modelChoices: modelChoicesValue(tenant),
    // No Meilisearch container unless `features.meilisearch` is on (the compose
    // profile is wired elsewhere; this only makes sure the flag reaches the container, since `SEARCH=true`
    // with no Meilisearch container behind it is every boot logging a failed connection).
    searchEnabled: String(tenant.features.meilisearch),
    // Only read inside the `helpUrl` block above, and only emitted when `tenant.helpUrl` is
    // set (blockFlags): the raw URL, rendered as given, no derivation.
    helpUrl: tenant.helpUrl ?? "",
    // Only read inside the `memoryBank` block, which only renders when `memoryBank()` is set.
    memoryUrl: memoryBank(tenant)?.url ?? "",
    // Only read inside the `memoryBank` block too: `memoryCleanupUrl()` is set exactly when `memoryBank()` is.
    memoryCleanupUrl: memoryCleanupUrl(tenant) ?? "",
    // Only read inside the `memoryBank` block too.
    memoryGateUrl: memoryGateUrl(tenant) ?? "",
    // Only read inside the `groupMemoryBank` block, which only renders when `groupMemoryBank()` is set.
    groupMemoryUrl: groupMemoryBank(tenant)?.url ?? "",
    // Only read inside the `artifacts` block, which only renders with `features.artifacts`.
    shareExpiryDays: String(tenant.sharing?.expiryDays ?? 30),
    sharePublicLinks: String(tenant.sharing?.publicLinks === true),
    guestDays: String(tenant.sharing?.guestDays ?? 30),
    guestMaxDays: String(tenant.sharing?.guestMaxDays ?? 90),
    guestsPerPerson: String(tenant.sharing?.guestsPerPerson ?? 10),
    // Single quoted as `accessJson` is; the block is dropped where there is no `mail`.
    mailJson: `'${JSON.stringify(tenant.mail ?? {}).replaceAll("'", "\\u0027")}'`,
    // Only read inside the `fileStorage` blocks, which only render with `storage.files.kind: s3`.
    fileBucket: fileStorageOf(tenant)?.bucket ?? "",
    fileRegion: fileStorageOf(tenant)?.region ?? "",
    fileEndpoint: fileStorageOf(tenant)?.endpoint ?? "",
    fileUrlExpirySeconds: String(fileStorageOf(tenant)?.urlExpirySeconds ?? ""),
    azureAccountName: azureStorageOf(tenant)?.account ?? "",
    azureContainer: azureStorageOf(tenant)?.container ?? "",
    artifactsRetentionDays: String(tenant.artifacts?.retentionDays ?? 14),
    artifactsNoticeDays: String(tenant.artifacts?.noticeDays ?? 10),
    artifactsUrl: `http://127.0.0.1:${artifactsPortFor(tenant)}`,
    // Only read inside the `tenantTexts` block, which only renders when `tenantTextsOf()` is set.
    tenantTexts: tenantTextsValue(tenant),
    // Only read inside the `face` block, which only renders with `features.face`.
    faceJson: faceValue(tenant),
    // Only read inside the `teams` block.
    outsiderBaseJson: `'${JSON.stringify(renderOutsiderBase({ memory: Boolean(tenant.features.memory && personalServer(tenant)) })).replaceAll("'", "\\u0027")}'`,
    // Only read inside the `outside` block, which only renders with `features.outside`.
    outsideJson: outsideValue(tenant),
    // Only read inside the `pictures` block, which renders when a voice has `pictures: true`.
    pictureRoutesJson: pictureRoutesValue(tenant),
    // Only read inside the `quickPrompts` block, which only renders with `features.quickPrompts`.
    quickPromptsJson: quickPromptsValue(tenant),
    // Only read inside the `writer` block.
    writerJson: turnJobValue(tenant, "writing"),
    // Only read inside the `secondRead` block.
    secondReadJson: turnJobValue(tenant, "secondRead"),
    agentDraftJson: turnJobValue(tenant, "agentDraft"),
    delegatedModelsJson: delegatedModelsValue(tenant),
    effortModelsJson: effortModelsValue(tenant),
    scheduleJobJson: scheduleJobValue(tenant),
    helperJobsJson: `'${JSON.stringify(helperJobsOf(tenant, agentIds)).replaceAll("'", "\\u0027")}'`,
    // Only read inside the `browserPanel` block: the live browser service's loopback address (`browser-live.mjs`).
    browserLiveUrl: `http://127.0.0.1:${BROWSER_LIVE_PORT}`,
    // Only read inside the `browserPanel` block: the browser broker's loopback address, which the machine relay's raw door forwards to.
    browserBrokerUrl: "http://127.0.0.1:8322",
    // Only read inside the `deploymentSkills` block: the loader's directories, in order, joined by `:`.
    deploymentSkillsDir: containerSkillDirs(tenant).join(":"),
    adminSkillsDir: containerAdminSkillDirs(tenant).join(":"),
    // Only read inside the `skillsLibrary` block: the team's directory, which may be absent, and where the head reaches the skills service's team-skills API.
    teamSkillsDir: TEAM_SKILLS_MOUNT,
    // Only read inside the `skillsLibrary` block: the people directory of the skills service's working copy, and the voice each agent is.
    peopleSkillsDir: PEOPLE_SKILLS_MOUNT,
    voiceAgentsJson: voiceAgentsValue(tenant, agentIds),
    syncedAgentsJson: syncedAgentsValue(agentIds),
    firstVoice: lendingVoice(tenant)?.id ?? "",
    projectsVoice: reachingVoice(tenant)?.id ?? "",
    skillsUrl: `http://127.0.0.1:${tenant.skills?.port ?? 8323}`,
    // Only read inside the `projectPages` block: the projects service's address, its `projects` server entry's without the MCP path.
    projectsUrl: `http://127.0.0.1:${loopbackServerPort(tenant.servers.find((server) => server.name === "projects") ?? {}) ?? 8335}`,
    // Only read inside the `plans` block: the planning service's address, its `planning` server entry's without the MCP path.
    planningUrl: `http://127.0.0.1:${loopbackServerPort(tenant.servers.find((server) => server.name === "planning") ?? {}) ?? DEFAULT_PLANNING_PORT}`,
    // Only read inside the `workspace` block (`features.workspace`): where the head reads a voice's file for a `fileRefs` argument.
    workspaceUrl: workspaceUrlOf(tenant),
    // Only read inside the `settings` block (`features.settings`): where the head reaches the Settings service.
    settingsUrl: settingsUrlFor(tenant),
    codeUrl: `http://127.0.0.1:${tenant.code.port}`,
    // Only read inside the `subscriptionProxy` block: the subscription proxy's loopback address (`VERA_SUBSCRIPTION_PROXY_PORT`).
    subscriptionProxyUrl: subscriptionProxyUrl(subscriptionProxyPort()),
    // Only read inside the `headAccess` block: `access-export.mjs`'s object, in single quotes like `TENANT_TEXTS` (an apostrophe is its `\u0027`).
    accessJson: `'${JSON.stringify(accessForHead(tenant) ?? {}).replaceAll("'", "\\u0027")}'`,
    // Only read inside the `connectService` block; the same address `render-librechat.mjs` gives a server's `connect_url`.
    connectUrl: tenant.connect?.url.replace(/\/+$/, "") ?? "",
    // Only read inside the `headAccess` block: `erasureTargets`, quoted the same way.
    erasureJson: `'${JSON.stringify(erasureTargets(tenant)).replaceAll("'", "\\u0027")}'`,
    exportJson: `'${JSON.stringify(exportTargets(tenant)).replaceAll("'", "\\u0027")}'`,
  };
}

/**
 * Pure substitution: fails loudly on an unknown `{{token}}` rather than shipping an env file
 * with a literal placeholder some tool then reads as its value.
 */
function substitute(content, values) {
  return content.replace(PLACEHOLDERS, (match, key) => {
    if (values[key] === undefined) throw new Error(`render-env: no value for placeholder {{${key}}} (from ${match})`);
    // An env file is one `NAME=value` per line: a value with a line break (or a NUL) would start a new variable of the
    // writer's choosing. Refused for every value, whoever wrote it (a hand edit of tenant.yaml included).
    if (/[\r\n\0]/.test(String(values[key]))) throw new Error(`render-env: the value of ${key} contains a line break or a NUL character, which would add a line to the environment file`);
    return values[key];
  });
}

// Entra's preset reads the `email` claim unless the tenant names another: its sign-in name need not be a mailbox a roster lists.
const oidcEmailClaim = (auth) => auth.emailClaim ?? (auth.provider === "entra" ? "email" : "");

/**
 * Renders `librechat.env` for `tenant`. Returns the rendered text; never writes a file and
 * never reads a credential.
 *
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @param {{ template?: string, agentIds?: Record<string, string> }} [paths] - `template` is the
 *   `.tmpl` file, defaulting to this repo's own `deploy/compose/librechat.env.tmpl`.
 * @returns {string}
 */
export function renderEnv(tenant, { template = DEFAULT_TEMPLATE_PATH, agentIds = {} } = {}) {
  const content = stripConditionalBlocks(readFileSync(template, "utf8"), blockFlags(tenant));
  return substitute(content, templateValues(tenant, { agentIds }));
}

/** True when `dir`, or any ancestor up to the filesystem root, contains a `.git` entry. */
function isInsideGitCheckout(dir) {
  let current = resolve(dir);
  while (true) {
    if (existsSync(join(current, ".git"))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * The directory a plain-string `tenant.credentials` ref resolves under: the install's flat `<clients dir>/<id>` layout (`clientsDir()` in install.mjs).
 */
export function credentialRootFor(tenant, clientsDir) {
  return join(clientsDir, tenant.id);
}

/**
 * Resolves one `tenant.credentials[ref]` entry to an absolute file path. A plain string is a
 * filename under `credentialRootFor(tenant, clientsDir)`; `{ path }` is relative to
 * `clientsDir` itself, for a credential whose real file lives under a different tenant's
 * directory (a layout that predates the flat-per-tenant convention every new ref
 * assumes). Only the shared clients directory has any sibling tenants to reach this way, so it
 * stays anchored there.
 */
export function resolveCredentialPath(clientsDir, tenant, value) {
  return typeof value === "string" ? join(credentialRootFor(tenant, clientsDir), value) : join(clientsDir, value.path);
}

/**
 * A `tenant.credentials` ref name is usually the literal env var LibreChat reads
 * (`HINDSIGHT_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_SERVICE_KEY_FILE`, ...), since `env_file`
 * entries are isolated sources compose never cross-interpolates (confirmed against
 * docker/compose#9980: a later `env_file` can only override an earlier one's value for the
 * SAME key, never expand `${OTHER_REF}`). `oidc`'s two refs (`OIDC_CREDENTIAL_REFS` in tenant.mjs) are named for what they hold in `tenant.yaml`
 * rather than LibreChat's own terser OIDC var names, so this is the one place that bridges the
 * two: every other ref passes through unchanged.
 *
 * A second: `GOOGLE_MCP_CLIENT_ID`/`_SECRET` -> `GOOGLE_OAUTH_CLIENT_ID`/`_SECRET`,
 * the names the gws compose service reads for its own Google OAuth client (upstream
 * `google-workspace-mcp` reads `GOOGLE_OAUTH_CLIENT_ID`, verified against the v1.28.0 image).
 * The tenant refs are deliberately NOT those names: the fork's Google social-login strategy reads
 * bare `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` (`api/server/socialLogins.js:91`), every ref
 * lands in the head's `secrets.env`, and a shared name would silently hand one
 * service the other's OAuth client. The `GOOGLE_MCP_` prefix keeps the two clients distinct, and
 * the aliased lines are inert to `api`: the fork never reads `GOOGLE_OAUTH_CLIENT_*` (grepped
 * across `product` 2026-09-22).
 */
export const CREDENTIAL_ENV_ALIASES = {
  OIDC_CLIENT_ID: "OPENID_CLIENT_ID",
  OIDC_CLIENT_SECRET: "OPENID_CLIENT_SECRET",
  GOOGLE_MCP_CLIENT_ID: "GOOGLE_OAUTH_CLIENT_ID",
  GOOGLE_MCP_CLIENT_SECRET: "GOOGLE_OAUTH_CLIENT_SECRET",
  // The head's bearer to the Settings service, under the name its route reads.
  SETTINGS_API_KEY: "TENANT_SETTINGS_API_KEY",
};

/** The address the head sends Settings requests to (`settings.url`, else the loopback port). */
export function settingsUrlFor(tenant) {
  return (tenant.settings.url ?? `http://127.0.0.1:${tenant.settings.port}`).replace(/\/+$/, "");
}

/** The file holding the head's bearer to the service, or null when the tenant declares none. */
export function settingsKeyPath(tenant, clientsDir = installClientsDir()) {
  const value = tenant.credentials[SETTINGS_CREDENTIAL];
  return value === undefined ? null : resolveCredentialPath(clientsDir, tenant, value);
}

/** A random bearer in a 0600 file at `path`, when there is none. Returns whether it made one. */
function makeKey(path) {
  if (existsSync(path)) return false;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
  return true;
}

/**
 * creates the bearer file (random, 0600) when the tenant turns the Settings service on and it is not there yet, so
 * the first render has a key to give the head and the service's first start reads the same one. Returns whether it did.
 */
export function ensureSettingsKey(tenant, clientsDir = installClientsDir()) {
  if (!tenant.features.settings) return false;
  const path = settingsKeyPath(tenant, clientsDir);
  return path !== null && makeKey(path);
}

/** The same for the planning service's bearer, which an installation may have without ever having written its name. */
export function ensurePlanningKey(tenant, clientsDir = installClientsDir()) {
  const value = tenant.features.planning ? tenant.credentials[PLANNING_CREDENTIAL] : undefined;
  return value !== undefined && makeKey(resolveCredentialPath(clientsDir, tenant, value));
}

/**
 * With `auth.kind: oidc`: creates the session secret the head signs its company sign-in session with (random, 0600) when the file the tenant names for it is not
 * there yet. Without that variable the head does not configure OpenID at all (`socialLogins.js`), so an installation moved to company sign-in by editing its tenant file
 * has to get one at its next render, like the Settings key. Returns whether it did.
 */
export function ensureOidcSessionSecret(tenant, clientsDir = installClientsDir()) {
  if (tenant.auth.kind !== "oidc" || tenant.credentials[OIDC_SESSION_SECRET_REF] === undefined) return false;
  return makeKey(resolveCredentialPath(clientsDir, tenant, tenant.credentials[OIDC_SESSION_SECRET_REF]));
}

/** Where the subscription proxy's rendered config and its persisted sign-ins are: `<state>/subscription-proxy.yaml`, `<data>/subscription-proxy`. */
export const subscriptionProxyConfigPath = (outDir) => join(outDir, "subscription-proxy.yaml");
export const subscriptionProxyAuthDir = (data) => join(data, "subscription-proxy");

/**
 * With `features.subscriptionProxy`: makes the proxy's two keys under the tenant's credential root (never rotated), writes its
 * `config.yaml` (0600, it holds both keys) and creates the directory its sign-ins persist in (0700; the container runs as uid 1000,
 * so the render user is expected to be 1000, docs/operate/subscription-proxy.md). Removes `logs/` from that directory: the files of
 * refused requests, conversation included, that a proxy rendered before `commercial-mode` wrote there. Returns the paths written, none
 * when the feature is off.
 */
export function renderSubscriptionProxy(tenant, { clientsDir = installClientsDir(), outDir, data }) {
  if (!tenant.features.subscriptionProxy) return [];
  const { apiKey, managementKey } = ensureProxyKeys(credentialRootFor(tenant, clientsDir));
  mkdirSync(outDir, { recursive: true });
  const config = subscriptionProxyConfigPath(outDir);
  writeFileSync(config, proxyConfig({ port: subscriptionProxyPort(), apiKey, managementKey }), { mode: 0o600 });
  chmodSync(config, 0o600);
  const auths = subscriptionProxyAuthDir(data);
  mkdirSync(auths, { recursive: true, mode: 0o700 });
  chmodSync(auths, 0o700);
  // An account removed by any other way than Settings (which sweeps at once) leaves its renewals behind until here.
  sweepRefreshReceipts(auths);
  rmSync(join(auths, "logs"), { recursive: true, force: true });
  return [config, auths];
}

/**
 * Writes `secrets.env` into `outDir`: one `REF=value` line per entry in `tenant.credentials`,
 * plus one `TENANT_INBOX_TOKENS=<json>` line when `tenant.inbox` is set, mode 0600.
 * Refuses to write into a git checkout or worktree, since a secret value belongs nowhere near
 * something `git add -A` could ever reach. Never logs or returns a value: the return is the
 * list of refs written, nothing else.
 *
 * `TENANT_INBOX_TOKENS` carries every sender's token in the clear, one line, because that is
 * the fork route's env fallback (`api/server/routes/tenant.js`'s `loadTokenMap`) and
 * `secrets.env` (and the few lines of it each of `THIRD_PARTY_ENV` is given) is where this render puts a raw credential value in an env file; there is
 * no mounted-file wiring here on purpose, since `deploy/compose/compose.yml`'s volumes are
 * owned by another change and env_file (already loaded by `api`) needs no
 * new mount at all. A deployment that would rather bind-mount the map instead can render
 * `TENANT_INBOX_TOKENS_FILE` at that same call site later; the route already accepts either.
 *
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @param {{ clientsDir?: string, outDir: string }} paths
 * @returns {{ path: string, refs: string[] }}
 */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The credentials Vera Code's service alone reads (a tracker app's, a project's delivery token, the runs' GitHub App key): the service is given its own copy of them, the head has no use
 * for them, and a private key is no line of an environment. One the tenant names anywhere else is the head's as any other.
 */
function codeServiceRefs(tenant) {
  const { installations, projects, githubApp } = tenant.code;
  // One of Settings' own that nothing points at any more (a removed App's key has lines) stays out as well.
  const own = Object.keys(tenant.credentials).filter((ref) => ref.startsWith(CODE_REF_PREFIX));
  const named = [...installations.flatMap(({ app }) => appCredentials(app)), ...projects.map((project) => project.credential), ...(githubApp ? [githubApp.privateKey, ...(githubApp.clientSecret ? [githubApp.clientSecret] : [])] : []), ...own];
  const elsewhere = JSON.stringify({ ...tenant, code: undefined, credentials: undefined });
  return new Set(named.filter((ref) => !new RegExp(`(?<![A-Za-z0-9_])${ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_])`).test(elsewhere)));
}

/** A credential's value, read through the vault, which must be one line: a line break would add an environment variable. */
function readSingleLine(path, tenant, ref, label = ref) {
  const value = readCredential(path, { aad: credentialAad(tenant.id, ref), tenant });
  if (/[\r\n\0]/.test(value)) throw new Error(`render-env: credential "${label}" holds a line break or a NUL character; a credential is one line`);
  return value;
}

export function renderSecrets(tenant, { clientsDir = installClientsDir(), outDir } = {}) {
  if (!outDir) throw new Error("render-env: outDir is required");
  if (isInsideGitCheckout(outDir)) {
    throw new Error(`render-env: refusing to write secrets.env inside a git checkout or worktree (${outDir})`);
  }

  // An inbox sender's tokenRef is consumed below, folded into the TENANT_INBOX_TOKENS map
  // instead of its own bare line: the same file backing two output lines under two different
  // names would put the same secret in the clear twice for no reason.
  const inboxTokenRefs = new Set((tenant.inbox?.senders ?? []).map((sender) => sender.tokenRef));
  // The bedrock provider's credential is the long AWS key: the secrets broker holds it and gives the head short-lived credentials instead (`src/secrets/bedrock-credentials.mjs`), so it is in no line of this file.
  const bedrockRef = bedrockCredentialRef(tenant);
  // The bucket user's key is consumed like an inbox token: written once, under the names the head's S3 client reads, not also under its own.
  const filesKey = fileStorageOf(tenant)?.credentials ?? null;
  const filesRefs = new Set(filesKey === null ? [] : [filesKey.accessKeyId, filesKey.secretAccessKey]);
  // Azure's connection string is consumed the same way, under the name the head's client reads.
  const azureRef = azureStorageOf(tenant)?.connectionString ?? null;
  if (azureRef !== null) filesRefs.add(azureRef);
  // A key Settings keeps for the store (`FILES_CREDENTIAL_REFS`) is never a line of its own, in use or not.
  for (const ref of Object.values(FILES_CREDENTIAL_REFS)) filesRefs.add(ref);
  const codeRefs = codeServiceRefs(tenant);
  // The mail server's password is written apart, in base64: it may hold any character, and compose would read a `$` or a quote of its own in it.
  const plainRefs = Object.keys(tenant.credentials).filter((ref) => !inboxTokenRefs.has(ref) && ref !== bedrockRef && !filesRefs.has(ref) && !codeRefs.has(ref) && (ref !== MAIL_PASSWORD_REF || tenant.mail === undefined));

  for (const ref of plainRefs) {
    if (!ENV_NAME.test(CREDENTIAL_ENV_ALIASES[ref] ?? ref)) throw new Error(`render-env: the credential name "${ref}" is not a valid environment variable name`);
  }
  const refs = plainRefs.map((ref) => CREDENTIAL_ENV_ALIASES[ref] ?? ref);
  const lines = plainRefs.map((ref) => {
    const path = resolveCredentialPath(clientsDir, tenant, tenant.credentials[ref]);
    let value;
    try {
      value = readSingleLine(path, tenant, ref);
    } catch (err) {
      throw new Error(`render-env: credential "${ref}" has no file at ${path} (${err.code ?? err.message})`);
    }
    return `${CREDENTIAL_ENV_ALIASES[ref] ?? ref}=${value}`;
  });

  // SharePoint's on-behalf-of exchange takes only a token whose audience is this app: the sign-in also asks for the app's own scope. It carries
  // the client id, so it is written here, over `librechat.env`'s line (compose reads this file second).
  if (tenant.documents?.sharepoint) {
    const clientId = lines.find((line) => line.startsWith("OPENID_CLIENT_ID=")).slice("OPENID_CLIENT_ID=".length);
    lines.push(`OPENID_SCOPE=${ENTRA_SCOPE} api://${clientId}/access_as_user`);
    refs.push("OPENID_SCOPE");
  }

  if (filesKey !== null) {
    for (const [ref, env] of [[filesKey.accessKeyId, FILES_ACCESS_KEY_ENV], [filesKey.secretAccessKey, FILES_SECRET_KEY_ENV]]) {
      const path = resolveCredentialPath(clientsDir, tenant, tenant.credentials[ref]);
      let value;
      try {
        value = readSingleLine(path, tenant, ref);
      } catch (err) {
        throw new Error(`render-env: credential "${ref}" has no file at ${path} (${err.code ?? err.message})`);
      }
      lines.push(`${env}=${value}`);
      refs.push(env);
    }
  }

  if (azureRef !== null) {
    const path = resolveCredentialPath(clientsDir, tenant, tenant.credentials[azureRef]);
    let value;
    try {
      value = readSingleLine(path, tenant, azureRef);
    } catch (err) {
      throw new Error(`render-env: credential "${azureRef}" has no file at ${path} (${err.code ?? err.message})`);
    }
    lines.push(`AZURE_STORAGE_CONNECTION_STRING=${value}`);
    refs.push("AZURE_STORAGE_CONNECTION_STRING");
  }

  if (tenant.mail?.user !== undefined) {
    const path = resolveCredentialPath(clientsDir, tenant, tenant.credentials[MAIL_PASSWORD_REF]);
    let value;
    try {
      value = readSingleLine(path, tenant, MAIL_PASSWORD_REF);
    } catch (err) {
      throw new Error(`render-env: credential "${MAIL_PASSWORD_REF}" has no file at ${path} (${err.code ?? err.message})`);
    }
    lines.push(`TENANT_MAIL_PASSWORD_B64=${Buffer.from(value, "utf8").toString("base64")}`);
    refs.push("TENANT_MAIL_PASSWORD_B64");
  }

  if (tenant.inbox?.senders?.length) {
    const resolved = tenant.inbox.senders.map((sender) => {
      const path = resolveCredentialPath(clientsDir, tenant, tenant.credentials[sender.tokenRef]);
      let value;
      try {
        value = readSingleLine(path, tenant, sender.tokenRef, sender.name);
      } catch (err) {
        throw new Error(`render-env: inbox sender "${sender.name}" token "${sender.tokenRef}" has no file at ${path} (${err.code ?? err.message})`);
      }
      return { name: sender.name, token: value, userId: sender.userId };
    });
    // A JSON map keys on the token, so two senders whose files hold the same value would
    // collapse into one entry and silently delete the other sender's access. Refused rather
    // than rendered, naming the senders and never a token value. Two refs may legitimately
    // share one FILE (the Slack app pair does), so the schema cannot catch this: only the
    // resolved values can.
    const byToken = new Map();
    for (const entry of resolved) {
      const seen = byToken.get(entry.token);
      if (seen) {
        throw new Error(`render-env: inbox senders "${seen}" and "${entry.name}" resolve to the same token; every sender needs its own token value`);
      }
      byToken.set(entry.token, entry.name);
    }
    const tokens = Object.fromEntries(resolved.map((entry) => [entry.token, entry.userId]));
    lines.push(`TENANT_INBOX_TOKENS=${JSON.stringify(tokens)}`);
    refs.push("TENANT_INBOX_TOKENS");
  }

  // The memory page's own name for the key the memory server already uses, so the fork
  // reads one fixed variable whatever this tenant called the credential. The same value, the same
  // file, a second name in the same secrets.env; the page's route sends it only in a
  // `GET` to the bank URL `TENANT_MEMORY_URL` names.
  // A tenant whose loader accepted the memory server has its ref in `credentials`; a hand-built
  // one that does not simply gets no key, and the head's page then reports itself unconfigured.
  // The group archive is read with the same key (one Hindsight, one key), so either archive makes the page configured.
  const bank = memoryBank(tenant) ?? groupMemoryBank(tenant);
  const bankCredential = bank ? tenant.credentials[bank.ref] : undefined;
  if (bankCredential !== undefined) {
    const path = resolveCredentialPath(clientsDir, tenant, bankCredential);
    let value;
    try {
      value = readSingleLine(path, tenant, bank.ref);
    } catch (err) {
      throw new Error(`render-env: credential "${bank.ref}" has no file at ${path} (${err.code ?? err.message})`);
    }
    lines.push(`TENANT_MEMORY_API_KEY=${value}`);
    refs.push("TENANT_MEMORY_API_KEY");
  }

  // A built-in provider whose `credential` is not the variable LibreChat itself reads (`OPENAI_API_KEY`, `GOOGLE_KEY`,
  // `ANTHROPIC_API_KEY`, ...) gets that variable too: the same file under the second name, in the same secrets.env, which both heads
  // read. A custom endpoint needs none, its `apiKey` names the credential's own variable.
  const written = new Set(refs);
  for (const provider of tenant.models.providers) {
    const native = KIND_SPEC[provider.kind].credential;
    const ref = credentialOf(provider);
    if (native === null || ref === null || ref === native || written.has(native) || tenant.credentials[ref] === undefined) continue;
    const path = resolveCredentialPath(clientsDir, tenant, tenant.credentials[ref]);
    let value;
    try {
      value = readSingleLine(path, tenant, ref);
    } catch (err) {
      throw new Error(`render-env: credential "${ref}" has no file at ${path} (${err.code ?? err.message})`);
    }
    lines.push(`${native}=${value}`);
    refs.push(native);
    written.add(native);
  }

  // The key the head's chat-approval hook and resume notification send to the escalation service
  // (`browser-gate-key.mjs`): created next to the rendered files once, never rotated by a render.
  // The head's question cards call the escalation service with the same key, so a tenant with the escalation
  // service gets it even with no browser mount.
  if (tenant.features.escalation || tenant.servers.some((server) => isBrowserMount(server.name))) {
    // Not in `refs`: that is the list of credential refs the tenant declared, and this one is generated.
    lines.push(`${BROWSER_GATE_KEY_ENV}=${ensureBrowserGateKey(outDir)}`);
  }
  // The keys of the signed identities (`identity-key.mjs`): one Ed25519 pair for each signer and the keyring the services check with, created once and never
  // rotated by a render. The shared secret of before still derives erased and plan account ids, and signed identities until these: a render over a `secrets.env`
  // without the marker below is the update to them, and keeps accepting it for that release.
  const outPath = join(outDir, "secrets.env");
  const before = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";
  const upgraded = new RegExp(`^${IDENTITY_KEY_ENV}=`, "m").test(before) && !before.includes(IDENTITY_SCHEME_LINE);
  lines.push(`${IDENTITY_KEY_ENV}=${ensureIdentityKey(tenant.id)}`, IDENTITY_SCHEME_LINE);
  ensureIdentityKeys(tenant.id, { upgraded, release: process.env.VERA_SERVICES_IMAGE || null });
  // The public halves of the keys the services that post notes sign with (`notice-key.mjs`), made here when absent: the head checks a note's token with them.
  lines.push(`${NOTICE_KEYS_ENV}=${ensureNoticeKeys(tenant.id)}`);
  // The bearer the head's memory mounts present to the memory gate. Made once under the tenant's credential root (`memory-gate.key`,
  // 0600, the gate reads the same file), never rotated by a render. Not in `refs`: it is generated, not declared.
  if (tenant.features.memory) lines.push(`${MEMORY_GATE_KEY_ENV}=${ensureMemoryGateKey(credentialRootFor(tenant, clientsDir))}`);
  // The head's key to the code service, for what it asks in a paired machine's name.
  if (tenant.features.code) lines.push(`${CODE_KEY_ENV}=${ensureCodeKey(credentialRootFor(tenant, clientsDir))}`);
  // The client key the head presents to the subscription proxy (the proxy's config carries the same one, `renderSubscriptionProxy`): made here
  // under the tenant's credential root when a `subscription` provider exists, never rotated by a render.
  if (subscriptionProviders(tenant).length > 0) lines.push(`${API_KEY_ENV}=${ensureProxyKeys(credentialRootFor(tenant, clientsDir)).apiKey}`);

  mkdirSync(outDir, { recursive: true });
  writeEnvFile(outPath, lines);
  writeThirdPartyEnv(outDir, lines);
  return { path: outPath, refs };
}

/** What each third party's container of the compose file reads of the head's `secrets.env`. It is given that in a file of its own (`<state>/<file>`), and nothing else. */
export const THIRD_PARTY_ENV = {
  "meilisearch.env": ["MEILI_MASTER_KEY"],
  "gws.env": ["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET"],
};

/** Writes each of `THIRD_PARTY_ENV` from the lines of `secrets.env`: every one of them, empty where the tenant has nothing for it, since compose refuses a project whose env file is missing. */
export function writeThirdPartyEnv(outDir, lines) {
  for (const [file, names] of Object.entries(THIRD_PARTY_ENV)) writeEnvFile(join(outDir, file), lines.filter((line) => names.includes(line.slice(0, line.indexOf("=")))));
}

function writeEnvFile(path, lines) {
  writeFileSync(path, `${lines.join("\n")}\n`, { mode: 0o600 });
  // `mode` on `writeFileSync` only applies at file creation (POSIX `open()` semantics): if the file already existed with looser permissions from a previous run,
  // re-asserting the mode here is what actually narrows it back down.
  chmodSync(path, 0o600);
}
