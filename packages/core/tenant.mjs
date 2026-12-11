// The tenant schema and loader (LOR-370). Everything that used to be a constant in
// sync-agents.mjs (`VOICE_OF`, `DENY`, `KEEP`, `EAGER_CEILING`, `VOICES`), the
// `mcpServers` block in librechat.yaml, and `APP_TITLE` in the env file becomes one file per
// tenant: `tenants/<id>/tenant.yaml`. A second tenant is a second file, not a second copy of
// 1,100 lines. `EXPECT` (measured tool counts/costs) is the one exception: LOR-371 gives it
// its own `tenants/<id>/measurements.json` instead, since it is data the sync writes back
// (`--record`), not data a person authors.
//
// `.strict()` on every object below on purpose: a typo'd key (`chatMneu`, `ceilling`) fails
// loudly here instead of being silently ignored the way it would be under `require("yaml")`
// plus a duck-typed reader.
//
// Field shapes are traced 1:1 to today's `packages/core/sync-agents.mjs` and
// `deploy/compose/librechat.yaml` (LOR-371 is the mechanical swap that reads THIS instead of
// those constants):
//   - `servers[]`            <- the `mcpServers:` block (name, transport, auth, chatMenu, timeout)
//   - `voices[].servers`     <- `VOICE_OF` inverted (server -> voices becomes voice -> servers)
//   - `voices[].deny`        <- `DENY` (per server, scoped to the servers this voice mounts)
//   - `voices[].keep`        <- `KEEP` (only the memory server uses this today)
//   - `voices[].eager`       <- `ALWAYS_LOADED`, filtered to what this voice mounts
//   - `voices[].ceiling`     <- `EAGER_CEILING`
//   - `voices[].subagents`   <- `childVoices` / `allowSelf` on the `chat` entry in `VOICES`
//   - `voices[].softDefault` <- `softDefault` on the same `VOICES` entries (LOR-371)
//   - `models.defaults`      <- `MAX_CONTEXT`/`MAX_OUTPUT`, unhomed by LOR-370, homed by LOR-371
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parse as parseYaml } from "yaml";
import { enumMessage, fieldMessage, withoutShadowedIssues } from "./zod-messages.mjs";
import { CLIENT_LOCALES, normalizeClientLocale } from "./client-locales.mjs";
import { checkTextMap, textsOf } from "./tenant-text.mjs";
import { FACE_EXPRESSIONS } from "./brand/face.mjs";
import { DEFAULT_PERSONALITY, PERSONALITY_TRAITS_MAX } from "./personality.mjs";
import { DEFAULT_NEVER_PICTURE_HOSTS, DEFAULT_NEVER_PICTURE_WORDS, HOST_PATTERN } from "./browser-live.mjs";
import { isBrowserMount } from "../browser-guard/gated-tools.mjs";
import { serviceGate } from "./service-servers.mjs";
import { HANDOFF_TOOLS_FLAG, offersHandoff, profileOfMount } from "../browser-guard/profile-mount.mjs";
import { CAPABILITIES, SECTIONS, AGENT_MODES, ALL as SCOPE_ALL } from "./capabilities.mjs";
import { SECRET_NAME, SecretSchema, entryProblems } from "./secret-schema.mjs";
import { APPROVAL_MODES, DEFAULT_ASK, DEFAULT_MODE, MAX_ENTRY_CHARS, MAX_FOLDERS, MAX_PATTERNS } from "./approval.mjs";
import { ACCOUNT_ID, CREDENTIAL_FILE_NAME, GWS_USER_SERVER_PORT, OPENWA_PORT, TELEGRAM_PORT, hostedOf, portOf } from "./hosted-servers.mjs";
import { unpinnedStdioPackage } from "./stdio-pin.mjs";
import { KIND_SPEC, NATIVE_SEARCH_KINDS, PROVIDER_ID_PATTERN, PROVIDER_KINDS, RESERVED_ENDPOINT_NAMES, SUBSCRIPTION_SERVICES, credentialOf, endpointOf, libreChatProviderName, rendersBuiltInAnthropic, providerOfRef, splitModelRef } from "./model-providers.mjs";
import { ALL_MODELS, normalizeWho, roleNameOf, whoKind } from "./model-grants.mjs";
import { OMP_DEFAULT_SETTINGS, OMP_MODEL_ROLES, OMP_RECALL_BUDGETS, OMP_THINKING_LEVELS, ompModelProblems } from "../harness-local/omp-config.mjs";

// Credential VALUES are forbidden anywhere in a tenant file, not just in fields shaped to hold
// one: a comment, a stray paste, or a default in the wrong key all leak the same way. This is
// checked against the raw file text before it is even parsed as YAML, so no schema shape can
// route around it. Prefixes only (never a full secret) so the rule itself carries nothing to
// leak: Linear (`lin_api_`), team-hub personal tokens (`thpt_`), Slack (`xoxb-`/`xoxp-`),
// Anthropic (`sk-ant-`), Google API keys (`AIza`).
export const CREDENTIAL_VALUE_PATTERN = /lin_api_|thpt_|xox[bp]-|sk-ant-|AIza/;

const nonEmpty = () => z.string().min(1);

// An email address that is trimmed and lower-cased once it is valid. A value that is not one never reaches the transform, and zod 3 then stopped the checks
// of every object around it (they read the cleaned value: a voice's owner against its servers' owners): `abort` is how zod 4 says the same.
const emailAddress = (message) => z.string().email({ error: message, abort: true }).transform((value) => value.trim().toLowerCase());

// A record whose keys are the members of `keys`, each optional. A key outside the list is refused at the key, naming the list, as it always was
// (`z.partialRecord(z.enum(keys), value)` reports it as an unrecognized key of the whole record instead).
const keyedRecord = (keys, value) => z.record(z.string().refine((key) => keys.includes(key), { error: (issue) => enumMessage(keys, issue.input) }), value);

// LOR-571: a string is the text in the tenant's default language; a map keyed by language tag adds
// the others. Which keys are allowed depends on `locale`, so the tenant-level refinement below
// checks them (`tenant-text.mjs`), and the helpers there read either form.
const translatable = () =>
  z.union([nonEmpty(), z.record(nonEmpty(), nonEmpty())], {
    error: () => "must be a non-empty string, or a map of language tag to non-empty string",
  });

// The fork's `MCP_SERVER_TITLE_PATTERN` (`packages/data-provider/src/mcp.ts`): the head refuses a title outside it.
const SERVER_TITLE = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}'\u2019 -]*$/u;

const hexColor = () => z.string().regex(/^#[0-9a-fA-F]{6}$/, "must be a 6-digit hex colour (\"#rrggbb\")");

// The glyphs `packages/core/brand/avatar.mjs` knows how to draw by hand, other than the
// universal `initial` fallback. Adding a new hand-drawn glyph is a change in both places: a
// case in the renderer's switch and a name here, kept together on purpose so the schema can
// never accept a glyph name the renderer does not recognise.
export const KNOWN_GLYPHS = ["check"];


// LOR-1011: the root voice's character. Every field has the product's neutral default (`personality.mjs`), so a tenant that
// writes none of them, or one of them, still has a complete personality. `tone`, `traits` and `status` are written into the
// root voice's prompt, in the language of the tenant file like `description`; `statusWords` are the lines the head's face says
// for each expression, which a person reads and which can therefore be translated.
const PersonalitySchema = z
  .object({
    tone: nonEmpty().default(DEFAULT_PERSONALITY.tone),
    traits: z.array(nonEmpty()).min(1).max(PERSONALITY_TRAITS_MAX).default([...DEFAULT_PERSONALITY.traits]),
    status: nonEmpty().default(DEFAULT_PERSONALITY.status),
    statusWords: keyedRecord(FACE_EXPRESSIONS, translatable()).default({}),
  })
  .strict();

const PersonaSchema = z
  .object({
    name: nonEmpty(),
    pronoun: nonEmpty(),
    // The model's own description of who it is (`render-prompt.mjs` writes it into the prompt).
    // One string on purpose: a persona speaks in one voice and answers in the language of the
    // person it talks to. What a person reads about the product (the manifest, the page's meta
    // description) is `brand.pwa.description`, which can be translated.
    description: nonEmpty(),
    personality: PersonalitySchema.prefault({}),
  })
  .strict();

const PwaSchema = z
  .object({
    name: translatable(),
    shortName: translatable(),
    /** Optional: what the manifest and the page's description meta say about the product, for
     *  the person reading it. Unset, it is `persona.description`, which is what a tenant that
     *  predates this field has always shown. */
    description: translatable().optional(),
    themeColor: nonEmpty(),
    backgroundColor: nonEmpty(),
    /** Optional: the installed PWA's status/navigation bars on Android are painted from the
     *  web manifest, not from the page's own CSS, so a single `themeColor` can only ever be
     *  right for one of the app's two appearances. Omitted, the tenant keeps today's one-file
     *  behaviour byte-for-byte (`render-brand.mjs` emits an identical `manifest.dark.webmanifest`
     *  as a harmless fallback target, never a 404, for a tenant that never opted in). */
    themeColorDark: nonEmpty().optional(),
    backgroundColorDark: nonEmpty().optional(),
  })
  .strict();

// One row per hue this tenant's mark and voice avatars may reference (`hue: studio`), never
// a raw hex anywhere else in this file or in the generator (`packages/core/brand/avatar.mjs`):
// see `docs/design/DECISIONS.md`, row of 2026-09-17. `fg`/`ring` are the identity's own ink
// (a client's real logo colour is fixed and identical in both themes; only the drawn glyphs
// change per theme), `bg` is the pale surface the square is filled with, chosen so `fg` on
// `bg` measures at least 4.5:1 (`packages/core/brand/contrast.test.mjs`) — ours to pick, even
// when the ink is a client's own trademark colour and no surface of theirs already fits.
const ColorTripleSchema = z
  .object({
    fg: hexColor(),
    bg: hexColor(),
    ring: hexColor(),
  })
  .strict();

const PaletteEntrySchema = z
  .object({
    fg: hexColor(),
    bg: hexColor(),
    ring: hexColor(),
    dark: ColorTripleSchema,
  })
  .strict();

// The app-wide accent LibreChat's own build bakes into `client/dist/assets/index.*.css` as
// two literal `--accent-primary`/`--accent-primary-hover` CSS custom properties, one pair per
// theme (`deploy/overlay/patch-css.mjs`, LOR-406 spike in `docs/overlay.md`). Optional and
// unrelated to `palette`: `palette` names per-voice avatar hues, this is the one hue applied
// to buttons, links and focus rings across the whole interface. A tenant that omits it (the
// primary stays neutral and the palette hues remain the only colour signal,
// `docs/design/brief.md`) ships the fork's own default teal untouched.
const ThemeSchema = z
  .object({
    accent: hexColor(),
    accentHover: hexColor(),
    dark: z.object({ accent: hexColor(), accentHover: hexColor() }).strict(),
  })
  .strict();

// The tenant's own mark (the PWA icon, the browser tab, the login page): exactly one glyph or
// one logo, never both and never a bare initial (a tenant without a drawn identity of its own
// picks a real logo instead; `initial` is a glyph like any other here, drawn as a letter
// rather than a stroke).
const BrandMarkSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("glyph"), glyph: z.enum([...KNOWN_GLYPHS, "initial"]), hue: nonEmpty() }).strict(),
  z.object({ kind: z.literal("logo"), logo: nonEmpty(), hue: nonEmpty() }).strict(),
]);

// A voice's own avatar: a hand-drawn glyph, a client's logo (SVG or, for a client with no
// vector art, a raster the generator embeds with `<image>`), or the bare `initial` fallback
// for a voice with neither yet. `logo` is a path relative to the tenant directory.
const VoiceAvatarSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("glyph"), glyph: z.enum(KNOWN_GLYPHS), hue: nonEmpty() }).strict(),
  z.object({ kind: z.literal("logo"), logo: nonEmpty(), hue: nonEmpty() }).strict(),
  z.object({ kind: z.literal("initial"), hue: nonEmpty() }).strict(),
]);

const BrandSchema = z
  .object({
    // Named hues, resolved by `hue:` fields on `mark` and on `voices[].avatar`. Never a raw
    // hex outside this map.
    palette: z.record(nonEmpty(), PaletteEntrySchema),
    mark: BrandMarkSchema,
    // The PWA manifest needs real values (a manifest cannot resolve a token), so these are
    // literal, not tokens.
    pwa: PwaSchema,
    // Unset: the overlay leaves the built CSS untouched (see `ThemeSchema` above).
    theme: ThemeSchema.optional(),
  })
  .strict();

const LegalSchema = z
  .object({
    // Paths to markdown files, relative to the tenant directory. A string is the one file there
    // is (the default language's). A map keyed by language tag gives one file per language, at
    // `legal/<language>/privacy.md` and `legal/<language>/terms.md` exactly (checked below).
    privacy: translatable(),
    terms: translatable(),
  })
  .strict();

// LOR-400: `render-env.mjs` needs these two exact names too (aliased to LibreChat's own
// `OPENID_CLIENT_ID`/`OPENID_CLIENT_SECRET` when it writes `secrets.env`, since `google-sso`
// wants a descriptive ref name in `tenant.yaml` rather than LibreChat's own terser one).
// Exported so the two call sites can never drift apart.
export const GOOGLE_SSO_CREDENTIAL_REFS = ["GOOGLE_OIDC_CLIENT_ID", "GOOGLE_OIDC_CLIENT_SECRET"];

const AuthSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("email-only") }).strict(),
  z
    .object({
      kind: z.literal("google-sso"),
      allowedDomain: nonEmpty(),
    })
    .strict(),
]);

const ModelRoutingSchema = z
  .object({
    // Model references (`<provider id>/<model id>`), each checked against the providers' lists. The person-driven ones only: the models of
    // the internal services are `models.services` (translation, skills, research, titles).
    chat: nonEmpty(),
    memoryAgent: nonEmpty(),
  })
  .strict();

const ModelDefaultsSchema = z
  .object({
    // Both are written explicitly because leaving either empty produces a window nobody
    // chose: LibreChat resolves an unset context as `(catalog_context - catalog_max_output)
    // * 0.95`, which spends a chunk of the window reserving room for an output length no
    // reply may ever use. Sync/render writes both into every voice's `model_parameters` and
    // into the picker's own preset, so the client shows the same ceiling the server budgets
    // with. Flagged unhomed by LOR-370; this is that home (LOR-371).
    maxContextTokens: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
  })
  .strict();

// The rendered `librechat.yaml`'s `titleConvo`/`titleModel`/`titlePrompt` on each endpoint
// (LOR-388). `language: "conversation"` (the default) asks the title model to write in
// whatever language the conversation itself is in; `language: "locale"` overrides that and
// asks for this tenant's own `locale` instead, for a tenant whose own UI language and its
// users' conversations do not agree (a picker in Italian where a conversation started in
// English should not have to fight the title language stays on the `conversation` default).
const ModelTitlesSchema = z
  .object({
    language: z.enum(["conversation", "locale"]).default("conversation"),
  })
  .strict();

// LOR-399: Bedrock's own Converse API guardrail, applied on every call
// (`GuardrailConfiguration`, the fork's `packages/api/src/types/bedrock.ts`). `trace` is the
// tenant's own on/off switch for whether the guardrail's assessment trace is logged (see
// `docs/tenants.md`'s runbook line: a PII-masking guardrail keeps this on so the
// masking stays provable); the fork also has an `enabled_full` trace level this schema never
// exposes, since nothing here needs the extra debug detail on top of a plain audit trail.
const BedrockGuardrailSchema = z
  .object({
    id: nonEmpty(),
    version: nonEmpty(),
    trace: z.boolean(),
  })
  .strict();

// LOR-698: a price per million tokens, an override of the fork's own table for a model the table does not know or
// a contract that differs from the list price. A subscription's rows are priced the same way ("would have cost").
const ModelPriceSchema = z
  .object({
    input: z.number().nonnegative(),
    output: z.number().nonnegative(),
    cacheRead: z.number().nonnegative().optional(),
    cacheWrite: z.number().nonnegative().optional(),
  })
  .strict();

// LOR-835: one grant of an API key (`providers[].grants`).
const ProviderGrantSchema = z
  .object({
    who: nonEmpty(),
    models: z.array(nonEmpty()).min(1).default([ALL_MODELS]),
  })
  .strict();

const ProviderModelSchema = z
  .object({
    // The id the provider's own API takes (and LibreChat's picker shows). It may hold a "/".
    id: nonEmpty(),
    label: nonEmpty(),
    price: ModelPriceSchema.optional(),
  })
  .strict();

// LOR-698: one provider LibreChat speaks to. What each kind needs (credential, baseURL, region) is `KIND_SPEC`'s; a field a
// kind does not take is refused rather than silently ignored.
const ProviderSchema = z
  .object({
    id: z.string().regex(PROVIDER_ID_PATTERN, "a provider id starts with a lowercase letter and holds lowercase letters, digits and hyphens"),
    kind: z.enum(PROVIDER_KINDS),
    label: nonEmpty(),
    // The NAME of an entry in `credentials` (the value is in the vault, never here). Optional for a kind with a default name
    // (`KIND_SPEC`), required for `openai-compatible`, refused for a kind with none.
    credential: nonEmpty().optional(),
    // `subscription` only: which plan the provider spends, signed in from the Accounts area of Settings (`SUBSCRIPTION_SERVICES`).
    service: z.enum(SUBSCRIPTION_SERVICES).optional(),
    baseURL: z.string().url().optional(),
    // bedrock picks the AWS region (and, via an `eu.`/`us.`/`global.` cross-region inference profile prefix on each model id,
    // the residency of the profile itself); vertex picks the Google Cloud location.
    region: nonEmpty().optional(),
    // LOR-399, bedrock only: the Converse API guardrail applied on every call.
    guardrail: BedrockGuardrailSchema.optional(),
    // LOR-399, bedrock only: an application inference profile ARN makes this tenant's Bedrock spend its own line in AWS Cost
    // Explorer; `buildBedrockExtras` maps every model id of this provider to this one ARN.
    inferenceProfileArn: nonEmpty().optional(),
    models: z.array(ProviderModelSchema).min(1),
    // LOR-835: who may use this key and with which models: `[{ who, models }]` (`model-grants.mjs`). `who` is an email, `role:<name>` or
    // `role:member`; `models` are ids this provider lists, or `*` (the default). Not for a `subscription` provider, whose people are given
    // on each of its accounts (the Accounts API). An administrator may use every model of every key; the role model lists
    // (`roles[].models`) still count as grants of those models to those roles.
    grants: z.array(ProviderGrantSchema).optional(),
  })
  .strict()
  .superRefine((provider, ctx) => {
    const spec = KIND_SPEC[provider.kind];
    const bad = (path, message) => ctx.addIssue({ code: "custom", path, message });
    const label = `provider "${provider.id}" (${provider.kind})`;
    if (endpointOf(provider) === null && RESERVED_ENDPOINT_NAMES.includes(provider.id)) bad(["id"], `${label} cannot be called "${provider.id}": LibreChat keeps that name for one of its own endpoints, and a custom endpoint takes its provider's id`);
    if (spec.needsService && !provider.service) bad(["service"], `${label} requires a service (${SUBSCRIPTION_SERVICES.join(" or ")})`);
    if (!spec.needsService && provider.service) bad(["service"], `${label} does not take a service (a subscription-only option)`);
    if (spec.baseURL === "required" && !provider.baseURL) bad(["baseURL"], `${label} requires a baseURL`);
    if (spec.baseURL === "refused" && provider.baseURL) bad(["baseURL"], `${label} does not take a baseURL`);
    if (spec.region === "required" && !provider.region) bad(["region"], `${label} requires a region`);
    if (spec.region === "refused" && provider.region) bad(["region"], `${label} does not take a region`);
    if (spec.credential === null && !spec.needsCredential && provider.credential) bad(["credential"], `${label} takes no credential`);
    if (provider.grants !== undefined && provider.kind === "subscription") bad(["grants"], `${label} takes no grants: a plan's people are given on each of its accounts, in Settings`);
    const granted = new Set();
    for (const [index, grant] of (provider.grants ?? []).entries()) {
      const who = normalizeWho(grant.who);
      if (who === null || who !== grant.who) bad(["grants", index, "who"], `${label} grants to "${grant.who}", which is not an email address (lowercase), "role:<role name>" or "service:<id>"`);
      else if (whoKind(who) === "service") bad(["grants", index, "who"], `${label} grants to "${who}": a service uses an API key through its model, not through a grant`);
      else if (granted.has(who)) bad(["grants", index, "who"], `${label} grants to "${who}" twice`);
      else granted.add(who);
      if (grant.models.includes(ALL_MODELS) && grant.models.length > 1) bad(["grants", index, "models"], `${label} lists "*" next to other models for ${grant.who}; "*" alone is every model`);
      for (const [at, id] of grant.models.entries()) {
        if (id !== ALL_MODELS && !provider.models.some((model) => model.id === id)) bad(["grants", index, "models", at], `${label} grants model "${id}" to ${grant.who}, which the provider does not list`);
      }
    }
    if (spec.needsCredential && !provider.credential) bad(["credential"], `${label} requires a credential (the name of an entry in credentials)`);
    // LOR-399: guardrail/inferenceProfileArn are AWS Bedrock's own Converse API and Cost Explorer mechanisms.
    for (const field of ["guardrail", "inferenceProfileArn"]) {
      if (provider[field] && provider.kind !== "bedrock") bad([field], `${label} does not take ${field} (a bedrock-only option)`);
    }
    const seen = new Set();
    for (const [index, model] of provider.models.entries()) {
      if (seen.has(model.id)) bad(["models", index, "id"], `${label} lists model "${model.id}" twice`);
      seen.add(model.id);
    }
  });

// LOR-698: the models of the internal services that run with no person at the keyboard (`SERVICE_IDS`): each is a model reference
// (`<provider id>/<model id>`), checked against the providers' lists. A service with no entry has no model and is off: translation keeps
// the original text, the skills learner does not run, no voice is offered `web_search`, and titles use the conversation's own model. The
// accounts that pay for a service whose model is on a `subscription` provider are given to it in Settings (`service:<id>` among an
// account's holders); a service on an API-key provider pays with that provider's key; `titles` is made inside a person's turn, so that
// person's own plan pays for it.
const ModelServiceSchema = z.object({ model: nonEmpty() }).strict();
const ModelServicesSchema = z
  .object({
    translation: ModelServiceSchema.optional(),
    skills: ModelServiceSchema.optional(),
    research: ModelServiceSchema.optional(),
    titles: ModelServiceSchema.optional(),
    // LOR-762: the model that writes each person's quick prompts. Unset, the title model (`quickPromptsModelRef`).
    quickPrompts: ModelServiceSchema.optional(),
    // LOR-992: the model that writes the title and wording of an approval card. Unset, the title model (`cardsModelRef`).
    cards: ModelServiceSchema.optional(),
  })
  .strict();

const ModelsSchema = z
  .object({
    providers: z.array(ProviderSchema).min(1),
    routing: ModelRoutingSchema,
    defaults: ModelDefaultsSchema,
    titles: ModelTitlesSchema.prefault({}),
    services: ModelServicesSchema.prefault({}),
  })
  .strict()
  .superRefine((models, ctx) => {
    const bad = (path, message) => ctx.addIssue({ code: "custom", path, message });
    const ids = new Set();
    for (const [index, provider] of models.providers.entries()) {
      if (ids.has(provider.id)) bad(["providers", index, "id"], `two providers share the id "${provider.id}"`);
      ids.add(provider.id);
    }
    // anthropic and vertex both render LibreChat's one built-in `anthropic` endpoint (vertex is an env switch
    // on that identity), so they cannot sit side by side. A Claude plan is a custom endpoint, so it can sit beside any of them.
    const anthropicIdentity = models.providers.filter(rendersBuiltInAnthropic);
    if (anthropicIdentity.length > 1) {
      bad(["providers"], `providers ${anthropicIdentity.map((provider) => `"${provider.id}"`).join(" and ")} (anthropic, vertex) both render LibreChat's one anthropic endpoint; declare only one of them`);
    }
    // Two providers of one other built-in endpoint would render it twice.
    for (const endpoint of new Set(models.providers.map(endpointOf).filter((name) => name && name !== "anthropic"))) {
      if (models.providers.filter((provider) => endpointOf(provider) === endpoint).length > 1) bad(["providers"], `more than one provider renders LibreChat's one ${endpoint} endpoint, so only one provider of it is allowed`);
    }
    // The ledger tells a turn's provider by the LibreChat endpoint and the model id (`TENANT_MODEL_PROVIDERS`), so one model id
    // may sit under two providers as long as they render to different endpoints; two providers on one endpoint serving one id
    // would be ambiguous.
    const owner = new Map();
    for (const [index, provider] of models.providers.entries()) {
      const endpoint = libreChatProviderName(provider);
      for (const [modelIndex, model] of provider.models.entries()) {
        const key = `${endpoint}\0${model.id}`;
        const first = owner.get(key);
        if (first !== undefined && first !== provider.id) bad(["providers", index, "models", modelIndex, "id"], `model "${model.id}" is served by providers "${first}" and "${provider.id}" on the same LibreChat endpoint "${endpoint}"; the ledger could not tell them apart`);
        else owner.set(key, provider.id);
      }
    }
  });

const TransportSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("streamable-http"),
      url: z.string().url(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("stdio"),
      command: nonEmpty(),
      args: z.array(z.string()),
      // Environment variables the process is started with, each one a credential NAME resolved
      // against `credentials` (never a value), rendered as `${NAME}` in the stdio entry's `env`
      // so the secret reaches the child through the api container's `secrets.env`.
      env: z.record(nonEmpty(), nonEmpty()).optional(),
    })
    .strict(),
]);

const ServerAuthSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("header"),
      header: nonEmpty(),
      // The credential NAME, resolved against `credentials` below. Never a value.
      ref: nonEmpty(),
      scheme: nonEmpty(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("oauth"),
      // All optional: a server using Dynamic Client Registration (a meetings or tracker connector)
      // supplies none of these and LibreChat registers its own client at runtime.
      authorizationUrl: z.string().url().optional(),
      tokenUrl: z.string().url().optional(),
      clientIdRef: nonEmpty().optional(),
      clientSecretRef: nonEmpty().optional(),
      scope: nonEmpty().optional(),
      redirectUri: z.string().url().optional(),
      tokenExchangeMethod: nonEmpty().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("oauth-user"),
      // LOR-411: a per-user OAuth server THIS deployment runs itself, and the only thing
      // that gates its compose service (render.mjs adds the `gws` Compose profile when any
      // server declares this kind; there is no `features` flag, the server list is the gate).
      // Unlike `oauth` (whose authorization server is someone else's - Slack, Atlassian,
      // a notetaker connector - and LibreChat is only the client storing each user's token in Mongo),
      // here the compose service IS its own OAuth 2.1 authorization server: it registers
      // clients dynamically, speaks PKCE, and binds each MCP session to the Google account
      // that authorized it, immutably (upstream `auth/oauth21_session_store.py:679-691`
      // at v1.28.0). What differs from `oauth` is therefore where isolation lives: the
      // server's own session-to-email store on the tenant's data volume, not only the
      // head's token DB.
      //
      // Both refs are REQUIRED here (optional on `oauth`, where DCR covers a vendor AS):
      // this server cannot run without a Google OAuth client of the tenant's own. Their
      // names must not collide with the head's, either: the fork reads bare
      // `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` for its own Google social-login strategy
      // (`api/server/socialLogins.js:91`, `product` read 2026-09-22), every credential ref
      // lands in the one `secrets.env` the api container also reads, and the gws container
      // reads the same file - a shared name would hand one service the other's client with
      // neither side failing. Hence the `GOOGLE_MCP_*` prefix; `render-env.mjs`'s
      // `CREDENTIAL_ENV_ALIASES` bridges to the names the server reads
      // (`GOOGLE_OAUTH_CLIENT_ID`/`_SECRET`). An undefined ref fails the load at the
      // servers/credentials cross-check below, naming the server.
      clientIdRef: nonEmpty(),
      clientSecretRef: nonEmpty(),
      scope: nonEmpty().optional(),
    })
    .strict(),
  z.object({ kind: z.literal("none") }).strict(),
]);

const HealthcheckSchema = z
  .object({
    tool: nonEmpty(),
    args: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();

// The write-approval gate (LOR-342), scoped per server. Mirrors `endpoints.agents.toolApproval`
// in `librechat.yaml`: `deny` blocks a matching tool outright even under `mode: bypass`, `ask`
// suspends it to the checkpointer for an in-chat approve/reject click. Patterns are bare tool
// names or `tool_search`-style globs (`save_*`), WITHOUT the `_mcp_<server>` suffix: the
// renderer (LOR-372) appends that suffix itself, once, so a rename of the server does not need
// every pattern rewritten by hand.
const ApprovalSchema = z
  .object({
    ask: z.array(nonEmpty()).default([]),
    deny: z.array(nonEmpty()).default([]),
  })
  .strict();

// LOR-934: the client a voice works for (`voices[].client`) is a slug, and the memory gate writes it as the tag `client:<slug>` on every memory that voice
// stores. It is the tag's value half: lowercase letters, digits, dots, hyphens and underscores (`acme`, `site-2`).
const CLIENT_SLUG = /^[a-z0-9][a-z0-9._-]*$/;

/** Hindsight's tools that only read: the only ones a group memory server may list in `readTools` (everything else asks). */
export const HINDSIGHT_READ_TOOLS = Object.freeze([
  "recall",
  "reflect",
  "list_memories",
  "get_memory",
  "list_tags",
  "list_mental_models",
  "get_mental_model",
  "list_documents",
  "get_document",
  "list_directives",
  "get_bank",
  "search_pages",
  "get_page_tree",
  "get_page",
  "list_operations",
  "get_operation",
]);

/** The bank a memory mount's URL names (`.../mcp/<bank>/`), or null when it is not exactly one bank segment. */
function mountedBank(server) {
  if (server.transport.kind !== "streamable-http") return null;
  try {
    const match = /^\/mcp\/([^/]+)\/$/.exec(new URL(server.transport.url).pathname);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

// LOR-766: a server the install itself runs (`hosted-servers.mjs`, docs/servers/gws.md, openwa.md, telegram.md). Names of files under the credential root, never
// values, and never a path of the box: a hosted server is a container, and a container has no path of the box's.
const credentialFile = nonEmpty().regex(CREDENTIAL_FILE_NAME, "a file name under the credential root (letters, digits, dot, dash and underscore; no directory)");
const HostedSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("google-workspace"),
      // The Google OAuth client this one account signs in through (the JSON Google gives: `installed` or `web`).
      clientFile: credentialFile,
      // The account the process is pinned to before its first consent. Unset, it is the one its credential store already holds.
      email: z.string().email().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("openwa"),
      // LOR-937: this person's session in the one OpenWA container (its name there), and the name the person's operator key is made under. Stable: renaming the server does not move the session.
      account: z.string().regex(ACCOUNT_ID, "an account is a lowercase name of letters, digits and hyphens, starting with a letter (32 at most)"),
      adminKeyFile: credentialFile.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("telegram"),
      // LOR-937: this person's directory of the Telegram volume (their session, aliases and transcripts), stable under a rename of the server.
      account: z.string().regex(ACCOUNT_ID, "an account is a lowercase name of letters, digits and hyphens, starting with a letter (32 at most)"),
      apiIdFile: credentialFile,
      apiHashFile: credentialFile,
      // LOR-768, optional: a second bearer the gate lets through, for the tools of the same machine that already speak to Telegram directly (the owner's coding agents), each rotated alone.
      userTokenFile: credentialFile.optional(),
      expectedUsername: z.string().regex(/^[A-Za-z0-9_]{4,32}$/, "a Telegram username without the @").optional(),
    })
    .strict(),
]);

/**
 * LOR-766, LOR-937: what only the whole server list can say about the servers the install hosts. WhatsApp and Telegram are each person's own: a server of either kind names its owner, a person has
 * at most one of each, no two share an account, and what the container is started with once (OpenWA's first key, Telegram's application) is named the same by all of a kind.
 * No two Google accounts share a port.
 */
function checkHosted(tenant, ctx) {
  const issue = (index, message, field = "hosted") => ctx.addIssue({ code: "custom", path: ["servers", index, field], message });
  for (const kind of ["openwa", "telegram"]) {
    const owners = new Map();
    const accounts = new Map();
    for (const server of hostedOf(tenant, kind)) {
      const index = tenant.servers.indexOf(server);
      if (!server.owner) {
        issue(index, `server "${server.name}" is hosted by ${kind}, which is a person's own account: name their email as its owner`, "owner");
        continue;
      }
      if (owners.has(server.owner)) issue(index, `servers "${owners.get(server.owner)}" and "${server.name}" are both ${kind} accounts of ${server.owner}: a person has one account of each`, "owner");
      else owners.set(server.owner, server.name);
      if (accounts.has(server.hosted.account)) issue(index, `servers "${accounts.get(server.hosted.account)}" and "${server.name}" are both the ${kind} account "${server.hosted.account}": each person's account is a session and a directory of its own`);
      else accounts.set(server.hosted.account, server.name);
    }
    const files = kind === "openwa" ? ["adminKeyFile"] : ["apiIdFile", "apiHashFile"];
    const first = hostedOf(tenant, kind)[0];
    for (const server of hostedOf(tenant, kind).slice(1)) {
      for (const file of files) {
        if (server.hosted[file] !== first.hosted[file]) issue(tenant.servers.indexOf(server), `server "${server.name}" names ${file} ${server.hosted[file] ?? "(none)"} and "${first.name}" names ${first.hosted[file] ?? "(none)"}: the installation has one ${kind} container, started once, so every ${kind} server names the same file`);
      }
    }
  }
  const taken = new Map();
  for (const server of hostedOf(tenant, "google-workspace")) {
    const port = portOf(server);
    if (taken.has(port)) issue(tenant.servers.indexOf(server), `server "${server.name}" is a hosted Google account on port ${port}, which "${taken.get(port)}" already uses: each account is its own process and its own port`);
    else taken.set(port, server.name);
  }
}

const ServerSchema = z
  .object({
    name: nonEmpty(),
    transport: TransportSchema,
    auth: ServerAuthSchema,
    // Out of the composer's own server picker, or in it. `librechat.yaml` sets this per
    // server; most are `false` because reaching them is a deliberate act through the voice
    // that carries them, not a toggle in the composer.
    chatMenu: z.boolean(),
    timeout: z.number().int().positive(),
    // The account/profile/bank this server acts as, so a guard has something to check a call
    // against (LOR-373). Free text, not an enum: it names a Google account, a Linear
    // workspace, a Chrome profile, or a memory bank, and those namespaces do not overlap.
    identity: nonEmpty(),
    // LOR-638: whose this server is. An email: the server (a browser profile, a mailbox, an account) is that user's
    // alone, and nobody else's role reaches it. Unset: it is shared, and the roles whose `connectors` list it reach it.
    // Every browser mount must name its owner.
    owner: emailAddress("a server owner must be an email address").optional(),
    // LOR-638: `install` (the default) is one account for everyone; `user` gives each user their own, which only the
    // memory server supports: its `identity` is then the owner's bank and every other user's is `<identity>-<user id>`
    // (`memory-bank.mjs`).
    scope: z.enum(["install", "user"]).default("install"),
    // LOR-638: which memory this server is, by field and never by name. `personal` mounts the signed-in person's one
    // private archive (`scope: user`, one bank in the URL); `group` mounts the installation's shared archive (`scope:
    // install`, a fixed bank, every write through an approval card). Unset: not a memory server.
    memory: z.enum(["personal", "group"]).optional(),
    // LOR-373's healthcheck hook. Optional: most servers have none yet.
    healthcheck: HealthcheckSchema.optional(),
    // `deny`/`ask` tool-approval patterns for this server; see `ApprovalSchema` above. Most
    // servers have neither, so this defaults to empty rather than being required everywhere.
    approval: ApprovalSchema.default({ ask: [], deny: [] }),
    // LOR-422: this server's mutating tools, declared once per server (the SEN-31 rule: a
    // write must not happen without an explicit click) and merged by `render-librechat.mjs`
    // into the same endpoint-level `toolApproval.ask` list the LOR-342 gate already uses,
    // with a one-line `reason` the in-chat card shows. Same pattern convention as `approval`
    // above: bare tool names or globs (`save_*`), WITHOUT the `_mcp_<server>` suffix the
    // renderer appends. LibreChat evaluates that list outside the model (SDK `decide()`:
    // deny -> ask -> allow -> bypass, `ask` checked before `bypass`, the fork's
    // node_modules/@librechat/agents/dist/esm/hooks/createToolPolicyHook.mjs:36-43), so a
    // matching call pauses for an approve/reject/edit click no model judgement can wave
    // through. Defaults to empty: a server whose writes are already gated by name in
    // `approval.ask` (the owner's own box) declares nothing here.
    writeTools: z.array(nonEmpty()).default([]),
    // LOR-935: the server's own mark, an SVG file of the tenant directory (`brand/logos/<x>.svg`, relative, never leaving the directory, like a voice's
    // avatar logo). It wins over every mark the product would recognise, and the head serves it through the same logo routes.
    logo: nonEmpty().refine((path) => /\.svg$/i.test(path) && !path.startsWith("/") && !path.includes("\\") && !path.split("/").includes(".."), "a server's logo is a relative path to an .svg file inside the tenant directory").optional(),
    // LOR-510: the inverse of `writeTools`, for a server whose tool list grows without this
    // file changing. `true` makes every tool of the server that `readTools` does not name
    // raise the same approval card a `writeTools` match does, so a tool nobody classified is a
    // write until somebody says otherwise. The renderer cannot ask the server which tools it
    // has, and the SDK ranks `ask` above `allow`, so the only offline encoding is to allow
    // what is known to be safe and let the endpoint fall through to `ask` for the rest
    // (`render-librechat.mjs`'s `buildToolApproval` has the whole account). MCP's
    // `readOnlyHint` annotation cannot count here: it is only visible over the wire, so
    // `assistant doctor` (LOR-511) is what tells you to add such a tool to `readTools`.
    gateUnclassified: z.boolean().default(false),
    // LOR-510: tools of this server known not to write (bare names or globs, no
    // `_mcp_<server>` suffix, same convention as `writeTools`). Only meaningful with
    // `gateUnclassified: true`; the schema refuses it otherwise rather than let it sit unread.
    readTools: z.array(nonEmpty()).default([]),
    // Mirrors `mcpServers.<name>.serverInstructions` in `librechat.yaml`. `true` uses the
    // server's own advertised instructions, a string overrides them verbatim, and omitting
    // this (the default) sends none: most servers do not carry usage instructions worth the
    // context tokens.
    serverInstructions: z.union([z.boolean(), nonEmpty()]).optional(),
    // LOR-412: a short, plain-language caveat about what this server can and cannot do,
    // rendered as LibreChat's own `mcpServers.<name>.description` (the fork's
    // `packages/data-provider/src/mcp.ts:175` carries the field, its
    // `packages/api/src/mcp/utils.ts:613` allowlist passes it through to the client, and
    // `client/src/components/MCP/MCPServerMenuItem.tsx:87-88` shows it to the user). Where
    // it matters, it matters exactly once: Brevo's official MCP authenticates with one
    // shared API key, so every action it takes is the same account's and no per-user
    // isolation is possible (see `docs/servers/`).
    limit: nonEmpty().optional(),
    // The name the head shows for this server where it shows one (a browser mount's card header
    // says "Chrome Studio", not "browser-studio"): rendered as `mcpServers.<name>.title`, in the
    // tenant's default language like every other single-valued text (`welcome`, `footer`). The
    // head accepts only letters, digits, spaces, hyphens and apostrophes in it (the fork's
    // `MCP_SERVER_TITLE_PATTERN`), which the tenant check below enforces for every language.
    title: translatable().optional(),
    // LOR-683: path prefixes under this server's own origin whose links in a tool result are files
    // (`["/attachments/"]` for the Google Workspace server, which saves a download and answers with a
    // link only it can open). The head fetches such a link from the server's transport origin and
    // under these prefixes only, stores it as a file of the conversation owned by whoever asked, reads
    // it back to the model and removes the link from what model and owner see (`docs/fork.md`,
    // "A file a tool hands back by link"). Unset or empty: a link in a result stays as written.
    // Each prefix starts and ends with `/` and carries no query, fragment, backslash, `%` or `..`;
    // a stdio server has no origin to lock to, so it cannot declare any (checked below).
    fileLinks: z.array(nonEmpty()).default([]),
    // LOR-766: this server is run by a container of the install, not by something of the box underneath. Absent: the entry names an address the
    // install does not serve (a vendor's, or a process of the host).
    hosted: HostedSchema.optional(),
  })
  .strict()
  .superRefine((server, ctx) => {
    if (server.memory === "personal") {
      if (server.scope !== "user") {
        ctx.addIssue({ code: "custom", path: ["scope"], message: `personal memory server "${server.name}" must be scope: user, so every person gets their own bank` });
      }
      if (mountedBank(server) === null) {
        ctx.addIssue({ code: "custom", path: ["transport", "url"], message: `personal memory server "${server.name}" must mount one bank (https://host/mcp/<bank>/), not a multi-bank endpoint a tool could name another bank on` });
      }
    }
    if (server.memory === "group") {
      if (server.scope !== "install") {
        ctx.addIssue({ code: "custom", path: ["scope"], message: `group memory server "${server.name}" is shared by the whole installation: it must be scope: install` });
      }
      if (mountedBank(server) === null) {
        ctx.addIssue({ code: "custom", path: ["transport", "url"], message: `group memory server "${server.name}" must mount one fixed bank (https://host/mcp/<bank>/)` });
      }
      if (!server.gateUnclassified) {
        ctx.addIssue({ code: "custom", path: ["gateUnclassified"], message: `group memory server "${server.name}" must set gateUnclassified: true, so a tool it does not list in readTools asks for approval` });
      }
      for (const tool of server.readTools) {
        if (!HINDSIGHT_READ_TOOLS.includes(tool)) {
          ctx.addIssue({ code: "custom", path: ["readTools"], message: `group memory server "${server.name}" lists "${tool}" in readTools, which is not a Hindsight read tool (${HINDSIGHT_READ_TOOLS.join(", ")})` });
        }
      }
    }
    if (!server.gateUnclassified && server.readTools.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["readTools"],
        message: `server "${server.name}" lists readTools but does not set gateUnclassified: true, so nothing would read them`,
      });
    }
    // `ask` outranks `allow`, so an entry named both as a read and as a write would still gate:
    // the read claim is silently void. A glob in `readTools` with a narrower write exception
    // (`get_*` read, `get_secret` write) is a legitimate carve-out and is not caught here.
    const gated = new Set([...server.writeTools, ...server.approval.ask, ...server.approval.deny]);
    for (const pattern of server.readTools) {
      if (gated.has(pattern)) {
        ctx.addIssue({
          code: "custom",
          path: ["readTools"],
          message: `server "${server.name}" names "${pattern}" in readTools and in writeTools/approval; it would still be gated, so pick one`,
        });
      }
    }
    for (const prefix of server.fileLinks) {
      if (!/^\/[^\\?#%]*\/$/.test(prefix) || prefix.includes("..") || prefix === "//") {
        ctx.addIssue({
          code: "custom",
          path: ["fileLinks"],
          message: `server "${server.name}" has a fileLinks prefix "${prefix}" that is not a path starting and ending with "/" (no query, fragment, "%", backslash or "..")`,
        });
      }
    }
    if (server.fileLinks.length > 0 && server.transport.kind !== "streamable-http") {
      ctx.addIssue({
        code: "custom",
        path: ["fileLinks"],
        message: `server "${server.name}" declares fileLinks but its transport is ${server.transport.kind}: only a streamable-http server has an origin the links can be locked to`,
      });
    }
    // LOR-1161: a package a stdio server runs from a registry is pinned, so the head's image carries it and no start downloads it.
    if (server.transport.kind === "stdio") {
      const unpinned = unpinnedStdioPackage(server.name, server.transport.command, server.transport.args);
      if (unpinned) ctx.addIssue({ code: "custom", path: ["transport", "args"], message: unpinned });
    }
    if (server.hosted) {
      const issue = (path, message) => ctx.addIssue({ code: "custom", path, message });
      const kind = server.hosted.kind;
      const port = portOf(server);
      let origin = null;
      try {
        origin = server.transport.kind === "streamable-http" ? new URL(server.transport.url) : null;
      } catch {
        origin = null;
      }
      if (!origin) issue(["hosted"], `server "${server.name}" is hosted (${kind}) and so is reached over streamable-http at the container's loopback address, not over ${server.transport.kind}`);
      else {
        if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || origin.pathname !== "/mcp" || origin.search || origin.hash) {
          issue(["transport", "url"], `server "${server.name}" is hosted (${kind}): its url is http://127.0.0.1:<port>/mcp, the loopback address its container publishes`);
        }
        if (kind === "openwa" && port !== OPENWA_PORT) issue(["transport", "url"], `server "${server.name}" is hosted by OpenWA, which publishes 127.0.0.1:${OPENWA_PORT}`);
        if (kind === "telegram" && port !== TELEGRAM_PORT) issue(["transport", "url"], `server "${server.name}" is hosted by the Telegram gate, which publishes 127.0.0.1:${TELEGRAM_PORT}`);
        if (kind === "google-workspace" && (port === null || port < 1024 || port > 65535 || [GWS_USER_SERVER_PORT, OPENWA_PORT, TELEGRAM_PORT, 3080, 27018].includes(port))) {
          issue(["transport", "url"], `server "${server.name}" is a hosted Google account on port ${port}, which is below 1024 or already the install's (${[GWS_USER_SERVER_PORT, OPENWA_PORT, TELEGRAM_PORT, 3080, 27018].join(", ")})`);
        }
      }
      if (kind === "google-workspace" && server.auth.kind !== "none") issue(["auth"], `server "${server.name}" is a hosted Google account: it answers on loopback and is pinned to one account, so its auth is \`none\` (a per-user authorization server is \`auth.kind: oauth-user\`, docs/servers/gws.md)`);
      if ((kind === "openwa" || kind === "telegram") && server.auth.kind !== "header") issue(["auth"], `server "${server.name}" is hosted by ${kind}: its door is a bearer, so auth.kind is \`header\` with the credential that holds it`);
    }
  });

const SubagentsSchema = z
  .object({
    childVoices: z.array(nonEmpty()),
    allowSelf: z.boolean(),
  })
  .strict();

const VoiceSchema = z
  .object({
    id: nonEmpty(),
    label: translatable(),
    description: translatable(),
    // Which voice a new conversation opens on. At most one voice in a tenant should set
    // this true; the render/sync step does not enforce that today (LOR-371 non-goal), so a
    // tenant with two is a data mistake to catch by reading the picker, not a schema error.
    softDefault: z.boolean().default(false),
    // Relative path (from this tenant's own directory) to the voice's own prompt file, e.g.
    // `prompts/voice/chat.md`. `render-prompt.mjs` appends it last, after this tenant's
    // `prompts/surfaces.md` and `prompts/memory.md` and the opening rules block (the corpus's
    // own for a coding-harness tenant, LOR-367/LOR-436): a voice describes how to talk, never
    // what is allowed.
    prompt: nonEmpty(),
    // How the voice's avatar is drawn: a glyph the generator knows, the voice's own logo file,
    // or the bare initial (LOR-375). Colours come from `brand.palette` by hue name.
    avatar: VoiceAvatarSchema,
    model: nonEmpty(),
    // The mount list: today's `VOICE_OF` inverted (server -> voices becomes voice -> servers).
    servers: z.array(nonEmpty()),
    // Per-server denylist, scoped to the servers this voice mounts. Mirrors `DENY`.
    deny: z.record(z.string(), z.array(z.string())).default({}),
    // Per-server allowlist, the inverse of `deny`. Mirrors `KEEP` (only `hindsight` uses this
    // today: nearly all of memory is excluded, the opposite shape from everything else).
    keep: z.record(z.string(), z.array(z.string())).default({}),
    // Tool keys (`<tool>_mcp_<server>`) that arrive with their schema already loaded, instead
    // of behind `tool_search`. Mirrors `ALWAYS_LOADED`, pre-filtered to this voice's mounts.
    eager: z.array(nonEmpty()).default([]),
    // The budget-token ceiling this voice's eager set may not cross. Mirrors `EAGER_CEILING`.
    ceiling: z.number().int().positive(),
    // Ask the model to write a one-sentence status for every tool call (LibreChat's
    // `tool_intents` capability, `describe_intent` on the agent's `tool_options`), shown on the
    // tool card while the call runs instead of the raw tool name. Costs one small parameter per
    // tool schema the voice loads, so it is opted into per voice, never tenant-wide.
    describeIntent: z.boolean().default(false),
    // LOR-995: the voice may stop to ask the person a question (`ask_user_question`) and put a card with buttons in the chat (`present_card`). Both tools
    // pause the run on the same interrupt, so they come together; the voice's agent gets `ask_user_question` in its tools and the head equips the card
    // tool beside it. Opt-in per voice: a voice that works unattended (a scheduled chat, a client voice) must not stop to ask.
    asks: z.boolean().default(false),
    // LOR-934: the client this voice works for, as a slug (`acme`). The memory gate adds the tag `client:<slug>` to every memory the voice writes, from this
    // field and never from anything the model sends, and the voice counts as a client voice (it is not given a person's own connectors unless the owner
    // picks them, LOR-839). The memory server is the one `memory: personal` server every voice mounts.
    client: z.string().regex(CLIENT_SLUG, "a client is a lowercase slug (letters, digits, dots, hyphens, underscores), like `acme`").optional(),
    // LOR-1122: whose this voice is. An email: the voice is that person's alone (nobody else sees it in the picker, in Settings or in a run, an
    // administrator included) and it mounts only servers owned by the same person or the installation's own services. Unset: shared.
    owner: emailAddress("a voice owner must be an email address").optional(),
    // Only a voice that can spawn children sets this (today: `chat` alone).
    subagents: SubagentsSchema.optional(),
  })
  .strict();

// The browser panel's own settings (`features.browserPanel`, docs/servers/browser.md "The browser panel"). Every field has a
// default, so a tenant file names only what it changes and a settings screen can be generated from this object.
const unique = (list) => [...new Set(list)];
const BrowserPanelSchema = z
  .object({
    // Host patterns the panel never photographs and never shows more than the host of, ADDED to the product's built-in list
    // (password managers, banks and payment dashboards, account and security pages, QR pairing pages; `DEFAULT_NEVER_PICTURE_HOSTS`).
    // `*` stands for any run of characters: `*.example.com`, `vault.*`. The loaded value is the built-in list plus these.
    neverPicture: z
      .array(z.string().toLowerCase().regex(HOST_PATTERN, { error: "a host pattern is lower-case letters, digits, dots, hyphens and `*`", abort: true }))
      .default([])
      .transform((own) => unique([...DEFAULT_NEVER_PICTURE_HOSTS, ...own])),
    // Words that, found in a tab's title or path, make it a page the panel never photographs (added to the built-in `vault`).
    neverPictureWords: z
      .array(z.string().toLowerCase().min(2, { abort: true }).max(40, { abort: true }))
      .default([])
      .transform((own) => unique([...DEFAULT_NEVER_PICTURE_WORDS, ...own])),
    // Per browser mount (the mount's name, `browser`, `browser-<profile>`): `off` shows that profile's tabs and history with no
    // picture at all. Default `on` for every profile.
    pictures: z.record(z.string(), z.enum(["on", "off"])).default({}),
    // `true` lists every profile of the box's registry, also those no voice mounts and the Settings area did not make (a
    // throwaway profile, a client's profile no voice uses yet); they are the installation owner's. Default `false`: the
    // voices' mounts and the profiles made in Settings only, since the registry is the machine's and may hold another
    // tenant's or the operator's own profiles.
    machineProfiles: z.boolean().default(false),
  })
  .strict();

const FeaturesSchema = z
  .object({
    dispatch: z.boolean(),
    escalation: z.boolean(),
    browser: z.boolean(),
    memory: z.boolean(),
    inboxPush: z.boolean(),
    budgetGuard: z.boolean(),
    meilisearch: z.boolean(),
    // LOR-497: the self-learning skills loop (`assistant-skills.service`): a git repo of skills
    // the head hot-reloads, a service that reflects after conversations, and the owner's skills
    // tools. Defaults to false so every tenant that predates it keeps loading and renders
    // nothing new; it needs the `skills` block and the `SKILLS_API_KEY` credential.
    skills: z.boolean().default(false),
    // LOR-560: `assistant-routine-notify.service`, the poller that tells the owner what his
    // scheduled chats did (`packages/routine-notify`). Default false. It posts through the inbox
    // route as one user per pass: it runs once per inbox sender.
    routineNotify: z.boolean().default(false),
    // LOR-560: `assistant-watch.service`, the URL and price watcher (`packages/watch-mcp`).
    // Default false. Needs a `watch` server entry (the loopback URL the unit binds), the
    // `WATCH_API_KEY` credential (its bearer) and one inbox user (its alerts are posted as him).
    watch: z.boolean().default(false),
    // LOR-545: `assistant-pages.service`, the saved drafts and documents with version-checked
    // writes (`packages/pages-mcp`). Default false. Needs a `pages` server entry (the loopback
    // URL the unit binds) and the `PAGES_API_KEY` credential (its bearer). No inbox user.
    pages: z.boolean().default(false),
    // LOR-617: the head's Artifacts page (`/artifacts`): the sketches, options and diagrams an agent
    // publishes into the tenant's artifacts directory (`artifacts.dir`), opened full screen in a
    // sandboxed frame, plus the push for a new one. On: render mounts that directory read-only into
    // the head and writes `TENANT_ARTIFACTS_DIR`; the escalation service watches it and pushes
    // (so the push needs `escalation`; the page does not). Default false so every tenant file that
    // predates it loads unchanged and renders nothing new.
    // LOR-649: also `assistant-artifacts.service`, the one writer of that directory, with an HTTP API
    // and an MCP endpoint over it (`packages/artifacts`). On, it needs an `artifacts` server entry
    // (the loopback URL the unit binds) and the `ARTIFACTS_API_KEY` credential (its bearer).
    artifacts: z.boolean().default(false),
    // The browser panel in the head: a fixed, collapsible right panel with every browser profile of the tenant, its
    // tabs, the picture of the tab in front and each tab's navigation history, live, replacing the per-profile browser
    // card in the chat (`assistant-browser-live.service`, `packages/browser-guard/live-server.mjs`). Default false so
    // every tenant file that predates it loads unchanged and keeps the card; needs `browser`, `escalation` and `dispatch`, and an `owner` on every browser mount.
    browserPanel: z.boolean().default(false),
    // LOR-634..636: the Settings area of the head and the host service behind it (`assistant-settings.service`,
    // `packages/settings`): an admin changes features, voices, connectors, credentials, roles and the appearance from
    // the head, every change is a commit in the tenant's own history with its author and an undo, and the service
    // applies what needs a render, a sync or a restart. Default false so every tenant file that predates it loads
    // unchanged and renders nothing new; needs the `SETTINGS_API_KEY` credential (the head's bearer to the service).
    settings: z.boolean().default(false),
    // The subscription proxy (`packages/core/subscription-proxy.mjs`, a container of the compose project): the Claude and ChatGPT plans
    // an administrator signs in from the Accounts area of Settings, served to the head with no API key. A `subscription` provider needs
    // it (its endpoint points at the proxy); it may also run with no provider yet, so an account can be signed in first. Default false
    // so every tenant file that predates it loads unchanged (docs/servers/subscription-proxy.md).
    subscriptionProxy: z.boolean().default(false),
    // LOR-762: quick prompts under the greeting of the new chat screen, written for each person from their own conversations, open runs,
    // schedules and memory by a background job of the head (docs/design/brief-quick-prompts.md). Default false so every tenant file that
    // predates it loads unchanged; with it off the screen shows no prompts and nothing runs.
    quickPrompts: z.boolean().default(false),
    // LOR-1015: the root voice's animated face (`brand/face.mjs`, the head's `Face`). On by default, since every installation's root
    // voice gets one (`docs/design/DECISIONS.md`, 2026-12-01); off, the head draws the mark as before and no person is offered the
    // face. Each person can also turn it off for themselves, in their device preferences.
    face: z.boolean().default(true),
    // LOR-783: the installation checks itself every minute (`doctor`'s container, ingress and connector checks) and pushes the owner once when
    // something breaks (two checks in a row) and once when it works again, with the check's own words; Settings shows the last result. Default
    // false so every tenant file that predates it loads unchanged. It runs as `assistant-self-monitor` (a compose service; on a devbox a timer
    // that asks `docker compose`), and it needs `access.ownerUserId`, the person whose devices it pushes to, to say anything.
    selfMonitor: z.boolean().default(false),
  })
  .strict();

// LOR-762: the quick prompts' own settings (`features.quickPrompts`). Every field has a default.
export const QUICK_PROMPTS_MAX = 8;
export const QUICK_PROMPT_CHARS = 120;
const QuickPromptsSchema = z
  .object({
    max: z.number().int().min(1).max(QUICK_PROMPTS_MAX).default(4).describe(`The most prompts one person is shown (1 to ${QUICK_PROMPTS_MAX}). The job returns only as many as that person's own data supports and never pads to this number.`),
    fallback: z
      .array(nonEmpty().max(QUICK_PROMPT_CHARS))
      .max(QUICK_PROMPTS_MAX)
      .default([])
      .describe("A few fixed prompts, the same for everyone, shown to a person with no conversation yet. Written in the tenant's language. Empty: such a person sees none."),
  })
  .strict();

// The MCP server names `render-librechat.mjs` mounts only when their gating feature is on
// (LOR-397), and the schema's own load-time cross-check below refuses a voice that mounts one
// while its feature is off, naming the voice and the server. A server name absent here is not
// feature-gated at all: its presence is entirely the tenant's own `servers:` list. A memory server is gated by
// `features.memory` whatever its name: use `featureOf(server)`, which knows both.
export const SERVER_FEATURE = {
  dispatch: "dispatch",
  escalation: "escalation",
  browser: "browser",
  skills: "skills",
  watch: "watch",
  pages: "pages",
  artifacts: "artifacts",
};

/** The `features` flag that gates `server` (LOR-397), or undefined: a memory server by its `memory` field, any other by its name. */
export const featureOf = (server) => (server.memory ? "memory" : SERVER_FEATURE[server.name]);

// Every `features` flag this schema accepts, in declaration order: the fixed list every command that reports or writes
// one entry per flag (`doctor`'s per-feature skip lines, LOR-397; the install scaffold) walks, so a flag added to
// `FeaturesSchema` above is only forgotten in one place if it is never added here too.
export const FEATURE_KEYS = Object.keys(FeaturesSchema.shape);

/** The `pages` tools that change or remove a document: all four must ask for approval. */
export const PAGES_WRITE_TOOLS = ["page_create", "page_edit", "page_delete", "page_restore"];

/** LOR-649: the credential name of the artifacts service's bearer, and the one tool that deletes an artifact (it needs the approval card). */
export const ARTIFACTS_CREDENTIAL = "ARTIFACTS_API_KEY";
export const ARTIFACTS_WRITE_TOOLS = ["close_artifact"];

/** The loopback port of a `watch`, `pages` or `artifacts` server entry, or `null` when it is anything the
 * unit could not serve (another host, scheme, path or transport). */
export function loopbackServerPort(server) {
  if (server.transport?.kind !== "streamable-http") return null;
  try {
    const url = new URL(server.transport.url);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/mcp" || !url.port) return null;
    return Number(url.port);
  } catch {
    return null;
  }
}

import { REPO_HOST_PATTERN, parseRepoUrl } from "./repo-url.mjs";
import { IngressSchema, ContainerHarnessSchema, MemorySchema, checkComposeProfile } from "./compose-profile.mjs";

// Where and how this tenant's installation runs (LOR-641, LOR-1126). Vera has one way to run: the compose installation. Every service of the product is a compose service, a
// reverse proxy of its own terminates TLS (`ingress`), and the harness is `container` (or `none`). The host profiles that came before it (`tunnel`: `systemd --user` units and a
// cloudflared unit on the box, `ec2-nginx`: nginx and a system unit) are gone, and a tenant file that names one fails to load and says to use `compose`.
const REMOVED_PROFILE = (value) => `deploy.profile "${value}" was removed (LOR-1126): Vera runs only as a compose installation. Set deploy.profile to "compose" (or delete the key: it is the default) and read docs/install.md for what changes.`;
const DeploySchema = z
  .object({
    profile: z
      .enum(["compose"], { error: (issue) => (issue.code === "invalid_value" ? REMOVED_PROFILE(issue.input) : undefined) })
      .default("compose"),
    // How the head is reached from outside the box; unset means `{ kind: acme }`.
    ingress: IngressSchema.optional(),
    // LOR-1126: kept in the shape only so the file that still names it fails to load with words that say what to do: it named a host path of the `ec2-nginx` profile, which a container does not have.
    credentialRoot: z.any().optional().describe("Removed (LOR-1126): it named a host path of the ec2-nginx profile. A tenant file that names it does not load."),
  })
  .strict()
  .superRefine((deploy, ctx) => {
    if (deploy.credentialRoot !== undefined) {
      ctx.addIssue({ code: "custom", path: ["credentialRoot"], message: "deploy.credentialRoot was removed (LOR-1126): it named a host path, which a container does not have. Each credential file is kept under <clients dir>/<tenant>/ and every service is given its own copy. Delete the key deploy.credentialRoot from tenant.yaml." });
    }
  });

// A relative credential ref (either form) containing a `..` path segment: refused at load
// time regardless of which root it eventually resolves under (LOR-414), since the whole point
// of a configurable `credentialRoot` is a boundary a ref cannot climb out of.
function hasParentTraversal(relPath) {
  return relPath.split(/[\\/]+/).some((segment) => segment === "..");
}

// The out-of-band inbox push route (LOR-334/LOR-405), a fork-only route
// (`api/server/routes/tenant.js`) that authenticates a bearer token against this map and
// delivers into `userId`'s conversation. `tokenRef` names an entry in `credentials` below
// (never a value here, same rule as every other ref in this file), one bearer token per
// sender: a deployment with several senders (a company tenant: many users, several senders) gets one
// row each, rather than one shared token that cannot tell them apart. Optional on the tenant
// as a whole: a deployment with no dispatch layer next to it configures no senders and the
// route answers 503, same posture as the single-token predecessor.
const InboxSenderSchema = z
  .object({
    // A label for logs and docs only (e.g. "dispatch", "worker"); never compared against
    // anything, so it carries no security meaning.
    name: nonEmpty(),
    tokenRef: nonEmpty(),
    // The LibreChat user id (a Mongo ObjectId string) this sender's token delivers into.
    userId: nonEmpty(),
    // LOR-637: the email of that user, so a service that knows a person by email (the owner of a browser profile) can find
    // their user id and so their sender. Optional; with several users, name it on every sender.
    email: emailAddress("an inbox sender email must be an email address").optional(),
  })
  .strict();

const InboxSchema = z
  .object({
    senders: z.array(InboxSenderSchema).min(1),
  })
  .strict();

// LOR-421: how long a conversation survives. `conversationsDays` maps onto LibreChat's
// `interface.temporaryChatRetention`, which is HOURS, min 1, max 8760
// (packages/data-provider/src/config.ts:2006 in the fork); the schema's bounds are that max
// divided by 24, so a valid tenant value can never render a config the fork's own schema
// rejects. `mode` is LibreChat's `retentionMode` enum verbatim
// (config.ts:1961-1964): `temporary` expires only temporary chats, `all` gives every
// conversation an expiry on the same clock, which is what a company tenant holding client
// data wants decided, in writing, before the data exists.
const RetentionSchema = z
  .object({
    conversationsDays: z.number().int().min(1).max(365),
    mode: z.enum(["temporary", "all"]),
  })
  .strict();

// The refill units LibreChat accepts for `balance.refillIntervalUnit`, copied from the fork's
// own enum (`packages/data-provider/src/balance.ts:1-8` on branch `product`) rather than
// imported: this repo validates the tenant file before any container ever reads it, and the
// copy is checked by `tenant.test.mjs` against a load of a bad unit. A typo'd unit fails the
// load instead of reaching LibreChat's zod parse, where it would be a startup crash far from
// the line that caused it.
const REFILL_INTERVAL_UNITS = ["seconds", "minutes", "hours", "days", "weeks", "months"];

// The per-user spend cap (LOR-419), rendered into LibreChat's own credit balance. The unit is
// LibreChat's internal one, not euros: a turn costs `amount * getMultiplier(model)` credits
// (`packages/api/src/middleware/checkBalance.ts:216-223` in the fork), so the conversion to
// money depends on the model price table and the real ceiling is tuned after a week of
// measurement on a live tenant. Semantics the fork gives these numbers, cited so nobody
// re-derives them wrong:
//   - `start` is granted once, to a user who has NO balance record yet (the sync middleware
//     only writes `tokenCredits` when the record is missing or null,
//     `packages/api/src/middleware/balance.ts:70-77`); it never claws back an account that
//     is already above it. The enforcement is on spend: a turn whose estimated cost exceeds
//     what is left is refused before the model call, `token_balance` violation
//     (`packages/api/src/middleware/checkBalance.ts:256-269`).
//   - `refill` is ADDED per interval, not clamped to a ceiling (auto-refill is a flat
//     `tokenCredits + refillAmount`, `packages/data-schemas/src/methods/transaction.ts:362-396`),
//     and only fires on a request that finds the interval due. So the sustained ceiling is
//     `refill` per `interval`; an untouched account drifts up to `start` plus one `refill`
//     per elapsed interval, and the cap bites only once it is spent down.
//
// LOR-706: `alerts` are the fractions of a window (a plan's 5 hours or week, a per-user allowance) at which the guard tells the
// administrators once per window. Never a limit: nothing is stopped at them (LOR-440). They are ascending, distinct, in (0, 1],
// at most four, and default to `DEFAULT_SPEND_ALERTS`. `perUser` is optional so an installation on subscriptions alone can
// still choose when it is told.
export const DEFAULT_SPEND_ALERTS = Object.freeze([0.8, 0.95]);
const SpendSchema = z
  .object({
    alerts: z
      .array(z.number().gt(0).lte(1))
      .min(1)
      .max(4)
      .refine((list) => list.every((value, index) => index === 0 || value > list[index - 1]), { message: "alert thresholds must be ascending and distinct" })
      .optional(),
    perUser: z
      .object({
        start: z.number().int().positive(),
        refill: z.number().int().positive(),
        interval: z
          .object({
            value: z.number().int().positive(),
            unit: z.enum(REFILL_INTERVAL_UNITS),
          })
          .strict(),
      })
      .strict()
      .optional(),
  })
  .strict();
// The 17 per-feature permission types LibreChat's role model knows, transcribed from the
// fork's own `PermissionTypes` enum (`packages/data-provider/src/permissions.ts:6-68`, branch
// `product`, read 2026-09-22), with the per-type capability bits each accepts taken from the
// matching `*PermissionsSchema` in the same file (lines 165-274). `sync-roles.mjs` validates a
// role's grants against this table before PATCHing them, and a name outside it is refused at
// load time below, because the upstream write path (updateAccessPermissions,
// `packages/data-schemas/src/methods/role.ts:291-306`) silently DROPS an unknown permission
// type and zod's per-type schemas strip an unknown bit: a typo here would quietly grant
// nothing while the tenant file claims it does.
export const PERMISSION_CAPABILITIES = {
  PROMPTS: ["USE", "CREATE", "SHARE", "SHARE_PUBLIC"],
  BOOKMARKS: ["USE"],
  MEMORIES: ["USE", "CREATE", "UPDATE", "READ", "OPT_OUT"],
  AGENTS: ["USE", "CREATE", "SHARE", "SHARE_PUBLIC"],
  MULTI_CONVO: ["USE"],
  TEMPORARY_CHAT: ["USE"],
  RUN_CODE: ["USE"],
  WEB_SEARCH: ["USE"],
  PEOPLE_PICKER: ["VIEW_USERS", "VIEW_GROUPS", "VIEW_ROLES"],
  MARKETPLACE: ["USE"],
  FILE_SEARCH: ["USE"],
  FILE_CITATIONS: ["USE"],
  MCP_SERVERS: ["USE", "CREATE", "SHARE", "SHARE_PUBLIC", "CONFIGURE_OBO"],
  REMOTE_AGENTS: ["USE", "CREATE", "SHARE", "SHARE_PUBLIC"],
  SKILLS: ["USE", "CREATE", "SHARE", "SHARE_PUBLIC"],
  SHARED_LINKS: ["CREATE", "SHARE", "SHARE_PUBLIC"],
  SCHEDULES: ["USE", "CREATE"],
};

// The 25 base system capabilities (`packages/data-schemas/src/admin/capabilities.ts:16-49`)
// that gate admin-surface ROUTES (`read:users`, `manage:roles`, ...). They are a different
// axis from `PERMISSION_CAPABILITIES`: the issue text called both "capabilities"; upstream
// these are `SystemCapabilities` grants on a principal (SystemGrant rows), while feature
// permissions live in the role document's `permissions` map. The derived forms the fork's
// `isValidCapability` also accepts (`manage:configs:<section>`, `assign:configs:<target>`,
// `packages/data-schemas/src/admin/capabilities.ts:106-118`) are NOT listed here: assigning a
// config-section scope to a hand-maintained tenant role is a decision per section, not a name
// a fixture can typo into existence.
export const SYSTEM_CAPABILITIES = [
  "access:admin",
  "read:users",
  "manage:users",
  "read:groups",
  "manage:groups",
  "read:roles",
  "manage:roles",
  "read:configs",
  "manage:configs",
  "assign:configs",
  "read:usage",
  "read:insights",
  "read:agents",
  "manage:agents",
  "manage:mcpservers",
  "manage:code_environments",
  "read:prompts",
  "manage:prompts",
  "read:skills",
  "manage:skills",
  "read:sharedlinks",
  "manage:sharedlinks",
  "read:assistants",
  "manage:assistants",
  "read:audit_log",
];

// One tenant role. LibreChat stores roles in the DB, never in `librechat.yaml`:
// `configSchema.strict()` (`api/server/services/Config/loadCustomConfig.js:119`) refuses an
// unknown top-level key, and the only yaml that reaches permissions is the `interface` block,
// which seeds exactly the two system roles USER and ADMIN
// (`packages/api/src/app/permissions.ts:132`). So this block is a source of truth the CLI
// (`sync-roles.mjs`) pushes over the admin HTTP API, and the renderer reads nothing from it:
// the tenant's `interface:` block already carries the fixed, deployment-wide toggles LOR-372
// reproduced, and no part of it is derived from a role name.
// LOR-1120: what a role leaves of how its members' assignments ask for approval (`approval.mjs`): the most permissive approval mode they may pick and whether they may name
// commands that never ask. Unset, nothing is held back; refused on the admin role, which holds no bound.
const ApprovalCapSchema = z
  .object({
    maxMode: z.enum(APPROVAL_MODES).optional().describe("The most permissive approval mode this role's members may choose for their assignments: always-ask-cached, always-ask, write or yolo (never ask). Unset: any."),
    allowPatterns: z.boolean().default(true).describe("Whether this role's members may name shell commands that never ask. Off: the list they saved is not applied."),
  })
  .strict();

const RoleSchema = z
  .object({
    name: nonEmpty(),
    // Per-type grants, e.g. `{ AGENTS: ["USE"], MEMORIES: ["USE", "READ"] }`. A type absent
    // from this map is written as all-false by `sync-roles.mjs` (a custom role document is
    // created with an empty permissions map, `createRoleHandler`,
    // `packages/api/src/admin/roles.ts:242-277`, so what is not said is not held).
    capabilities: keyedRecord(Object.keys(PERMISSION_CAPABILITIES), z.array(nonEmpty())),
    // Admin system capabilities as the bare `SystemCapabilities` strings (`read:audit_log` is
    // a SystemGrant row on the role principal, not a feature permission). `sync-roles` asserts
    // exactly this set and nothing else: the fork resolves MANAGE_X -> READ_X implications at
    // `hasCapabilityForPrincipals`, `packages/data-schemas/src/methods/systemGrant.ts:230-234`,
    // so an implied read never needs its own grant and the declared list is the stored list.
    system: z.array(z.enum(SYSTEM_CAPABILITIES)).default([]),
    members: z.array(z.string().email("member must be an email address")).default([]),
    // The role whose members are assigned LibreChat's ADMIN system role: the custom-role
    // assignment route refuses every other system name (`addRoleMemberHandler`,
    // `packages/api/src/admin/roles.ts:529-531`), but `ADMIN` is the one it accepts. Feature
    // permissions resolve by the user's role NAME (`getRoleByName(user.role)`, e.g.
    // `packages/api/src/tools/rolePermissions.ts`), so a member of an admin role is always
    // read against the ADMIN document, never against this one: capability grants on a role
    // carrying this flag are dead text, and `checkRoles` below refuses them. Exactly one role
    // per tenant may set it.
    admin: z.boolean().default(false),
    // LOR-639: the product capabilities this role holds (`capabilities.mjs`), the voices (ids) and connectors (server
    // names) its members get, `["*"]` for every one. A member of the role marked `admin` holds everything, so
    // `checkRoles` refuses `grants` there.
    grants: z.array(z.enum(CAPABILITIES)).default([]),
    voices: z.array(nonEmpty()).min(1).default([SCOPE_ALL]),
    connectors: z.array(nonEmpty()).min(1).default([SCOPE_ALL]),
    // LOR-761: whether this role's members see the voice picker. Off (the default): they see none, every new chat starts on the
    // tenant's default voice (`voices[].softDefault`, or the first voice they hold) and the head refuses a new chat on another voice
    // for them; a conversation already on another voice keeps working. On: the picker lists the voices in `voices`. Unlike
    // `grants`, `models` and `sections`, the administrator role carries it too (its members hold every voice either way).
    voicePicker: z.boolean().default(false),
    // LOR-696: the sections of Vera this role's members see (`capabilities.mjs`, `SECTIONS`). Unset, every section: what a
    // person saw before the list existed. An empty list is allowed (chats only). Refused on the admin role, which sees all.
    sections: z.array(z.enum(SECTIONS)).optional(),
    // LOR-699: the models (`<provider id>/<model id>`) this role's members may pick besides their voice's own. Empty: the voice's
    // own model only. Refused on the admin role, which may pick every model. Each reference is checked against the providers.
    models: z.array(nonEmpty()).default([]),
    // LOR-1120: how far this role's members may loosen the approval of their assignments (`approval.mjs`). Refused on the admin role.
    approval: ApprovalCapSchema.optional(),
    // Removed (LOR-1111): omp is the only coding agent, so a role no longer lists which ones its members may use. A tenant file that names either key does not load (`removedAgentKey`).
    agents: z.any().optional().describe("Removed (LOR-1111): omp is the only coding agent, so there is no agent to enable, default or choose. A tenant file that names it does not load."),
    defaultAgent: z.any().optional().describe("Removed (LOR-1111): omp is the only coding agent, so there is no agent to enable, default or choose. A tenant file that names it does not load."),
  })
  .strict();

// LOR-637..639: how an installation tells its users apart. Off (the default), the installation has one user, the
// owner: nothing is scoped, no request needs an identity and every record is the owner's, exactly as before this
// block existed. On, every record (a run, a gate, a push subscription, a memory bank, a browser profile) belongs to
// the user it was made for, a request with no signed identity is refused (`scope.mjs`), and what a person may do is
// what their role grants (`capabilities.mjs`).
const MemberAccessSchema = z
  .object({
    grants: z.array(z.enum(CAPABILITIES)).default([]),
    voices: z.array(nonEmpty()).min(1).default([SCOPE_ALL]),
    connectors: z.array(nonEmpty()).min(1).default([SCOPE_ALL]),
    sections: z.array(z.enum(SECTIONS)).optional(),
    // LOR-761: as `roles[].voicePicker`.
    voicePicker: z.boolean().default(false),
    // LOR-699: as `roles[].models`.
    models: z.array(nonEmpty()).default([]),
    // LOR-1120: as `roles[].approval`.
    approval: ApprovalCapSchema.optional(),
    // Removed (LOR-1111): as `roles[].agents`.
    agents: z.any().optional().describe("Removed (LOR-1111): omp is the only coding agent, so there is no agent to enable, default or choose. A tenant file that names it does not load."),
    defaultAgent: z.any().optional().describe("Removed (LOR-1111): omp is the only coding agent, so there is no agent to enable, default or choose. A tenant file that names it does not load."),
  })
  .strict();

const AccessSchema = z
  .object({
    // The installation's owner: an administrator who cannot be demoted by a roster, and the user every record made
    // before records carried their user belongs to. Required.
    owner: emailAddress("access.owner must be an email address"),
    // The owner's id in the head (the one `inbox.senders[].userId` names for them). Needed only to deliver what an
    // installation recorded before it had several users: a record with no user belongs to the owner, and a push for it
    // goes to the devices subscribed under this id. Unset, it is the one user id the tenant's inbox senders name when
    // there is exactly one (`scope.mjs`, `ownerUserIdOf`).
    ownerUserId: nonEmpty().optional(),
    // LOR-695: where agents are made. `central` (the default): the voices, edited in Settings only; nobody builds an agent in
    // the head, an administrator included. `personal`: the roles whose sections hold `agents` also build their own, beside the
    // voices; a synced voice is never editable there.
    agents: z.enum(AGENT_MODES).default("central"),
    // The built-in member role: everyone signed in who is in no declared role.
    member: MemberAccessSchema.prefault({}),
  })
  .strict();

// Load-time role checks (LOR-418), run over the parsed roles:
//  - every capability name must exist in the fork's own tables (see the two constants above:
//    an unknown permission TYPE or an unknown bit is silently dropped by the upstream write
//    path, so it must fail here instead);
//  - role names must not collide with the two system roles or the two reserved path segments
//    (`isSystemRoleName`/`RESERVED_ROLE_NAMES`, `packages/api/src/admin/roles.ts:13-34`; a
//    collision is a 409 at create time upstream, and here the whole tenant should not load);
//  - at most one role may carry `admin: true`, and that role must carry no grants at all: its
//    members resolve against the ADMIN principal, which already holds everything;
//  - an email may appear in at most one roster (user.role is a single string).
function checkRoles(tenant, ctx) {
  const seen = new Set();
  let adminRoles = 0;
  const memberRoles = new Map();
  for (const [index, role] of tenant.roles.entries()) {
    const lower = role.name.toLowerCase();
    if (lower === "user" || lower === "admin") {
      ctx.addIssue({
        code: "custom",
        path: ["roles", index, "name"],
        message: `role "${role.name}" collides with the system role "${role.name.toUpperCase()}"`,
      });
    } else if (role.name === "members" || role.name === "permissions") {
      ctx.addIssue({
        code: "custom",
        path: ["roles", index, "name"],
        message: `role name "${role.name}" is reserved by the admin API's sub-paths`,
      });
    } else if (seen.has(lower)) {
      ctx.addIssue({
        code: "custom",
        path: ["roles", index, "name"],
        message: `duplicate role "${role.name}"`,
      });
    }
    seen.add(lower);

    for (const [type, caps] of Object.entries(role.capabilities)) {
      const allowed = PERMISSION_CAPABILITIES[type];
      for (const cap of caps) {
        if (!allowed.includes(cap)) {
          ctx.addIssue({
            code: "custom",
            path: ["roles", index, "capabilities", type],
            message: `role "${role.name}" grants unknown capability "${cap}" for ${type} (valid: ${allowed.join(", ")})`,
          });
        }
      }
    }

    // `user.role` is one string (addRoleMemberHandler sets it,
    // `packages/api/src/admin/roles.ts:553`), so one email in two declared rosters has no
    // satisfying instance: sync-roles applies file order and the last wins, silently
    // depending on how the two blocks happen to sort in the file. Refused at load.
    for (const email of role.members) {
      const key = email.toLowerCase();
      if (memberRoles.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["roles", index, "members"],
          message: `${email} is a member of both "${memberRoles.get(key)}" and "${role.name}"; a user holds exactly one role`,
        });
      } else {
        memberRoles.set(key, role.name);
      }
    }

    // Every admin-router in the fork sits behind `access:admin` BEFORE its own capability
    // check (`router.use(requireJwtAuth, requireAdminAccess)`, e.g.
    // `api/server/routes/admin/grants.js:30` and `api/server/routes/admin/roles.js:36`): a
    // role granted `read:users` without `access:admin` reaches a 403 on every route it was
    // meant to unlock. Refused at load rather than discovered as an empty admin panel.
    if (role.system.length > 0 && !role.admin && !role.system.includes("access:admin")) {
      ctx.addIssue({
        code: "custom",
        path: ["roles", index, "system"],
        message: `role "${role.name}" grants admin capabilities but not "access:admin", without which every admin route answers 403`,
      });
    }

    // A member of this role holds the ADMIN system role, so capability checks resolve against
    // the ADMIN principal: the ROLE principal in `getUserPrincipals` is the user's `role` string
    // (`packages/data-schemas/src/methods/userGroup.ts:891`), which sync-roles sets to "ADMIN"
    // for these members, and ADMIN's startup seed already holds all 25 capabilities
    // (`seedSystemGrants`, `packages/data-schemas/src/methods/systemGrant.ts:516-546`) plus
    // every feature permission (`permissions.ts:45+` roleDefaults). Anything declared on this
    // document is provably never consulted, so both maps are refused rather than ignored.
    if (role.admin) {
      adminRoles += 1;
      if (Object.keys(role.capabilities).length > 0 || role.system.length > 0 || role.grants.length > 0 || role.sections !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["roles", index],
          message: `admin role "${role.name}" carries capability, system or section grants, but its members resolve against the ADMIN principal, which holds everything already (and sees every section); this document needs members only`,
        });
      }
      if (role.models.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["roles", index, "models"],
          message: `admin role "${role.name}" lists models, but its members may pick every model already; this document needs members only`,
        });
      }
      if (role.approval !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["roles", index, "approval"],
          message: `admin role "${role.name}" caps how its members' assignments ask for approval, but an administrator holds no bound; this document needs members only`,
        });
      }
    }

    // `access.agents: central` closes the builder for everyone (`interface.agents.create: false`, and every role document is
    // written with AGENTS.CREATE off), so a role naming that bit would be dead text: refused rather than ignored.
    if (!role.admin && tenant.access.agents !== "personal" && (role.capabilities.AGENTS ?? []).includes("CREATE")) {
      ctx.addIssue({
        code: "custom",
        path: ["roles", index, "capabilities", "AGENTS"],
        message: `role "${role.name}" grants AGENTS.CREATE, but access.agents is "central": nobody builds an agent in the head. Set access.agents to "personal" and give the role the "agents" section instead`,
      });
    }
    if (!role.admin && tenant.access.agents !== "personal" && (role.capabilities.MARKETPLACE ?? []).includes("USE")) {
      ctx.addIssue({
        code: "custom",
        path: ["roles", index, "capabilities", "MARKETPLACE"],
        message: `role "${role.name}" grants MARKETPLACE.USE, but access.agents is "central": the marketplace is closed for everyone. Set access.agents to "personal" to open it`,
      });
    }
  }
  if (adminRoles > 1) {
    ctx.addIssue({
      code: "custom",
      path: ["roles"],
      message: `${adminRoles} roles marked admin: true; exactly one is allowed`,
    });
  }
}

// LOR-637..639: the load-time checks of `access`, `roles[].grants|voices|connectors`, `servers[].owner|scope`. Every refusal
// names what to change. Pages and artifacts are per person (their documents carry the user they were made for), so they
// run like the rest.
const SHARED_SERVICES = ["dispatch", "escalation", "skills", "watch", "pages", "artifacts"];
function checkAccess(tenant, ctx) {
  const issue = (path, message) => ctx.addIssue({ code: "custom", path, message });
  const voiceIds = new Set((tenant.voices ?? []).map((v) => v.id));
  const serverNames = new Set(tenant.servers.map((s) => s.name));
  const checkLists = (path, source, label) => {
    for (const voice of source.voices ?? []) {
      if (voice !== SCOPE_ALL && !voiceIds.has(voice)) issue([...path, "voices"], `${label} lists voice "${voice}", which this tenant does not define`);
    }
    for (const server of source.connectors ?? []) {
      if (server !== SCOPE_ALL && !serverNames.has(server)) issue([...path, "connectors"], `${label} lists connector "${server}", which is not one of this tenant's servers`);
    }
  };
  checkLists(["access", "member"], tenant.access.member, "access.member");
  for (const [index, role] of tenant.roles.entries()) checkLists(["roles", index], role, `role "${role.name}"`);
  for (const [index, server] of tenant.servers.entries()) {
    if (server.owner && (server.memory || SHARED_SERVICES.includes(server.name))) {
      issue(["servers", index, "owner"], `"${server.name}" is a service of the installation, not of one person: it cannot have an owner`);
    }
    if (isBrowserMount(server.name) && !server.owner) {
      issue(["servers", index, "owner"], `browser mount "${server.name}" has no owner: a browser profile belongs to one user, so name their email`);
    }
    if (server.scope === "user") {
      if (server.memory !== "personal") issue(["servers", index, "scope"], `servers[].scope "user" is supported for a personal memory server (memory: personal) only, not "${server.name}"`);
      if (server.owner) issue(["servers", index, "scope"], `"${server.name}" cannot be both owned by one user and scoped per user`);
    }
  }
}

// LOR-832: a screen handoff is a tool of the browser mount that drives the profile (`--handoff-tools`, `browser-guard/handoff-tools.mjs`), not a server
// of its own. A tenant that still declares the old `handoff-<name>` server (the dispatch service's `/handoff/<profile>` on loopback) is refused with the
// way across; and a mount that turns the tools on must be able to reach the dispatch service the way `dispatch` does, for the profile it drives.
const HANDOFF_PROFILE = /^[a-z0-9][a-z0-9-]{0,31}$/;
function checkHandoffMounts(tenant, ctx) {
  const issue = (path, message) => ctx.addIssue({ code: "custom", path, message });
  const dispatch = tenant.servers.find((server) => server.name === "dispatch");
  for (const [index, server] of tenant.servers.entries()) {
    if (server.transport.kind === "streamable-http") {
      let path = "";
      try {
        const url = new URL(server.transport.url);
        if (url.hostname === "127.0.0.1") path = url.pathname;
      } catch {
        /* a url the transport check already refused */
      }
      if (path.startsWith("/handoff/")) {
        issue(["servers", index], `server "${server.name}" is a screen-handoff server (${path}), which is no longer a kind of server: remove it and add "${HANDOFF_TOOLS_FLAG}" to the args of the browser mount that drives that profile, before the "--" (docs/tenants.md, "Handoff servers: migrating an existing tenant")`);
      }
      continue;
    }
    if (!offersHandoff(server)) continue;
    if (!isBrowserMount(server.name)) {
      issue(["servers", index, "transport", "args"], `"${HANDOFF_TOOLS_FLAG}" belongs to a browser mount (a server named "browser" or "browser-<profile>"), not to "${server.name}"`);
      continue;
    }
    const profile = profileOfMount(server);
    if (!HANDOFF_PROFILE.test(profile)) {
      issue(["servers", index, "identity"], `browser mount "${server.name}" has "${HANDOFF_TOOLS_FLAG}" but drives the profile "${profile}", which is not a profile name the handoff service takes (lowercase letters, digits and hyphens, up to 32)`);
    }
    if (!dispatch || dispatch.transport.kind !== "streamable-http" || dispatch.auth.kind !== "header") {
      issue(["servers", index, "transport", "args"], `browser mount "${server.name}" has "${HANDOFF_TOOLS_FLAG}", which asks the dispatch service for the handoff: this tenant needs a "dispatch" server (streamable-http, auth: header) for it`);
    }
  }
}

// LOR-638, LOR-934: the shape of a tenant's memory servers as a set. One archive per person means exactly one personal server (the one that names the
// person's bank) whenever the tenant has memory at all, mounted by every voice that needs it, and the installation has at most one group archive. What a
// write is tagged with is the voice's (`voices[].client`), never a second mount of the same bank.
function checkMemory(tenant, ctx) {
  const issue = (path, message) => ctx.addIssue({ code: "custom", path, message });
  const personal = tenant.servers.map((server, index) => ({ server, index })).filter(({ server }) => server.memory === "personal");
  const groups = tenant.servers.map((server, index) => ({ server, index })).filter(({ server }) => server.memory === "group");
  if (groups.length > 1) {
    issue(["servers", groups[1].index, "memory"], `at most one group memory server is allowed, found ${groups.length}: ${groups.map(({ server }) => `"${server.name}"`).join(", ")}`);
  }
  if (personal.length > 1) {
    issue(["servers", personal[1].index], `a tenant has exactly one memory server per role, found ${personal.length} with memory: personal (${personal.map(({ server }) => `"${server.name}"`).join(", ")}): mount the one on every voice that needs it, and name a client voice's client with voices[].client (the memory gate tags its writes)`);
  }
  // The bank a memory server's URL mounts is the bank the page, the dispatch and the voice's tools read: its `identity` says which, so the two cannot differ.
  for (const { server, index } of [...personal, ...groups]) {
    const mounted = mountedBank(server);
    if (mounted !== null && mounted !== server.identity) {
      issue(["servers", index, "identity"], `memory server "${server.name}" mounts bank "${mounted}" but its identity is "${server.identity}": they must be the same bank`);
    }
  }
  if (personal.length === 0 && !tenant.features.memory) return;
  if (personal.length === 0) {
    issue(["servers"], "a tenant with memory needs exactly one personal memory server (memory: personal), found 0");
    return;
  }
  if (personal.length > 1) return;
  // Everyone but the owner has the bank `<identity>-<user key>` (memory-bank.mjs): a group bank named like the owner's, or like any of those, would be the archive of one person shared by all.
  const own = personal[0].server.identity;
  for (const { server, index } of groups) {
    if (server.identity === own || server.identity.startsWith(`${own}-`)) {
      issue(["servers", index, "identity"], `group memory server "${server.name}" must not have the identity "${server.identity}": "${own}" and "${own}-<user>" are people's personal banks, so the shared archive needs a name that neither is`);
    }
  }
}

// LOR-497: where a tenant's learned skills live and how the loop that writes them is bounded.
// Every number under `limits` and `learner` is optional here on purpose: the defaults belong to
// `packages/skills` (`DEFAULT_LIMITS`, `LEARNER_DEFAULTS`), which is the code that enforces
// them, and a tenant file only names what it changes.
const SkillsSchema = z
  .object({
    repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "must be <owner>/<name>"),
    branch: nonEmpty().default("main"),
    dir: nonEmpty().optional(),
    port: z.number().int().min(1024).max(65535).default(8323),
    // The email the service authors its commits as. Optional: unset, the package uses a GitHub
    // noreply address, so a tenant never gets somebody else's identity by default.
    gitEmail: z.string().email().optional(),
    // LOR-925: the id this installation's own box has among the machines of a person's library. A dispatched run is given the library skills that reach coding agents with no
    // machine restriction; with this set it is also given the ones restricted to this machine (the skills about this box). Unset, a run gets the unrestricted skills only.
    machine: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "must be lowercase letters, digits and hyphens, at most 40, starting with a letter or digit")
      .optional(),
    limits: z
      .object({
        perVoice: z.number().int().positive(),
        bodyChars: z.number().int().positive(),
        bodyLines: z.number().int().positive(),
        descriptionMax: z.number().int().positive(),
        referenceChars: z.number().int().positive(),
        references: z.number().int().nonnegative(),
      })
      .partial()
      .strict()
      .default({}),
    learner: z
      .object({
        idleMinutes: z.number().positive(),
        minToolCalls: z.number().int().nonnegative(),
        minUserTurns: z.number().int().positive(),
        maxPerDay: z.number().int().positive(),
        maxMutationsPerDay: z.number().int().positive(),
        pruneUnusedDays: z.number().int().positive(),
        reviewEveryHours: z.number().positive(),
        lookbackHours: z.number().positive(),
        transcriptChars: z.number().int().positive(),
        tickSeconds: z.number().positive(),
        maxTurns: z.number().int().positive(),
      })
      .partial()
      .strict()
      .default({}),
  })
  .strict();

// LOR-630: the product's own skill trees (`skills/shared`, `skills/head`, `skills/worker`, docs/skills.md). Every field has a
// default, so the block is only written to change one. `head` mounts `shared` and `head` into the head next to the learned
// skills; `workers` gives a dispatched worker `shared` and `worker`; `voices` narrows which voices of the tenant see the
// head's product skills at all (unset: every voice), and a skill's own `metadata.voices` narrows it further.
const SkillTreesSchema = z
  .object({
    head: z.boolean().default(true),
    workers: z.boolean().default(true),
    voices: z.array(nonEmpty()).optional(),
  })
  .strict();

// LOR-617: the Artifacts page's settings (`features.artifacts`). Every field has a default, so the block
// is only written to change one. `retentionDays` and `noticeDays` are what the page says to the person
// (when an open artifact is deleted, and from which day it warns); the deletion itself is done by whatever
// publishes the artifacts, so a tenant that changes them changes that tool's sweep to match.
const ArtifactsSchema = z
  .object({
    // Where the published artifacts live on the host (one directory per artifact). Unset: `<state dir>/artifacts`.
    dir: nonEmpty().optional(),
    // How many days an artifact stays open before it is deleted.
    retentionDays: z.number().int().positive().default(14),
    // From which day the list says "deleted in N days".
    noticeDays: z.number().int().positive().default(10),
    // LOR-649: the most one request to the artifacts service, and one artifact once decoded, may carry (bytes).
    maxBytes: z.number().int().min(65536).max(268435456).default(33554432),
  })
  .strict()
  .refine((a) => a.noticeDays < a.retentionDays, { message: "noticeDays must be less than retentionDays", path: ["noticeDays"] });

// LOR-634: the Settings service's own settings (`features.settings`). Every field has a default.
export const SETTINGS_CREDENTIAL = "SETTINGS_API_KEY";
export const DEFAULT_SETTINGS_PORT = 8328;
const SettingsSchema = z
  .object({
    port: z.number().int().min(1024).max(65535).default(DEFAULT_SETTINGS_PORT).describe("The loopback port the Settings service listens on."),
    url: z
      .string()
      .trim()
      .url()
      .refine((value) => /^https?:$/.test(new URL(value).protocol) && !new URL(value).username, "settings.url is an http(s) address with no credentials")
      .optional()
      .describe("The address the head reaches the Settings service at. Unset: http://127.0.0.1 and the port above. A deployment whose head and service are on different networks (containers) names the service here."),
    rebuild: z
      .enum(["queue", "run"])
      .default("queue")
      .describe("What a change that is baked into the head's image (brand, legal pages) does. `queue`: the change is saved and the Settings area says the image must be rebuilt, which an operator does. `run`: the service rebuilds the image itself, which takes several minutes."),
  })
  .strict();

// LOR-529: the container browsers' block shape and cross-field rules live with the code that reads them.
import { ContainerBrowserSchema, checkContainerBrowser } from "@assistant/harness-container/config.mjs";

// LOR-565: the language of the head. `default` is what a person with no choice of their own
// (no cookie, no stored setting) is shown, before the browser's language: the render writes it
// where the client reads it first (`TENANT_DEFAULT_LOCALE`, docs/tenants.md). `supported` is
// the set of languages the tenant claims the head and its text are fit for, and must hold the
// default. Both are checked against the locales the head ships (`client-locales.mjs`), so a tag
// the head cannot show fails `assistant render` instead of opening in English. The old string
// form (`locale: it-IT`) still loads and means `{ default: it-IT, supported: [it-IT] }`.
const LocaleSchema = z.preprocess(
  (value) => (typeof value === "string" ? { default: value, supported: [value] } : value),
  z
    .object({
      default: nonEmpty(),
      supported: z.array(nonEmpty()).min(1),
      // LOR-729: the zone a new schedule starts in, when the people of this deployment share one. Absent: the person's own browser's.
      timezone: nonEmpty()
        .refine(
          (zone) => {
            try {
              new Intl.DateTimeFormat("en", { timeZone: zone });
              return true;
            } catch {
              return false;
            }
          },
          { message: "is not a time zone name (an IANA name such as Europe/Rome)" },
        )
        .optional(),
    })
    .strict()
    .superRefine((locale, ctx) => {
      const shipped = `the head ships: ${CLIENT_LOCALES.join(", ")}`;
      const unknown = (path, tag) => ctx.addIssue({ code: "custom", path, message: `"${tag}" is not a language the head can show (${shipped})` });
      const normalizedDefault = normalizeClientLocale(locale.default);
      if (normalizedDefault === undefined) unknown(["default"], locale.default);
      const normalizedSupported = locale.supported.map((tag, index) => {
        const code = normalizeClientLocale(tag);
        if (code === undefined) unknown(["supported", index], tag);
        return code;
      });
      if (normalizedDefault !== undefined && !normalizedSupported.includes(normalizedDefault)) {
        ctx.addIssue({ code: "custom", path: ["supported"], message: `must include the default "${locale.default}"` });
      }
    }),
);

/** The words of the refusal when a tenant file still names a key the GitHub App replaced (LOR-813): which key, what replaced it, and what to delete from the file and from the credentials. */
function removedKeyMessage(key, credential) {
  const named = typeof credential === "string" && credential !== "" ? ` and the credential it names ("${credential}", in \`credentials\` and in the credentials directory)` : "";
  return `${key} was replaced by the GitHub App (LOR-813): each person connects their own GitHub from Settings and no token or key is kept for the installation. Delete the key ${key}${named} from tenant.yaml.`;
}

/** The words of the refusal when a tenant file still names a key that chose among coding agents (LOR-1111): omp is the only one, so there is nothing to choose and the key is to be deleted. */
function removedAgentKeyMessage(key) {
  return `${key} was removed (LOR-1111): omp is the only coding agent, so there is no agent to enable, default or choose. Delete the key ${key} from tenant.yaml.`;
}

// LOR-1125: what the coding agent does in an assignment, set here and edited in Settings, never read from a machine: the model of each of its roles (a model of `models.providers[]`, as
// `<provider id>/<model id>`, one the agent can reach: `omp-config.mjs`), the thinking level, its memory, the installation's standing instructions for it and the skills it may not use. The run's
// `config.yml` is built from this block each time a run starts, so a change applies to the next run. Every field has a default, so the block is only written to change one.
const DispatchAgentSchema = z
  .object({
    models: keyedRecord(OMP_MODEL_ROLES, nonEmpty())
      .default({})
      .describe("The model each role of the coding agent uses, by role (default, smol, slow, plan, commit, task, vision): a model of one of the providers, as <provider id>/<model id>. A role left out is the agent's own choice among the models the run can spend."),
    thinking: z
      .enum(OMP_THINKING_LEVELS)
      .optional()
      .describe("How hard the coding agent thinks on a model that can reason: minimal, low, medium, high, xhigh or max, or auto, which lets it pick for each turn. Unset: its own default (high)."),
    memory: z
      .object({
        enabled: z.boolean().default(OMP_DEFAULT_SETTINGS.memory.enabled).describe("Give an assignment its person's memory archive through the memory gate (when the installation has memory). Off: an assignment has no memory."),
        autoRecall: z.boolean().optional().describe("Recall from the archive on the first turn of the assignment. Unset: on."),
        autoRetain: z.boolean().optional().describe("Retain the transcript to the archive as the assignment goes and at its end. Unset: on."),
        recallBudget: z.enum(OMP_RECALL_BUDGETS).optional().describe("How much a recall may search: low, mid or high. Unset: mid."),
        recallTimeoutMs: z.number().int().min(1000).max(600_000).default(OMP_DEFAULT_SETTINGS.memory.recallTimeoutMs).describe("How long the agent waits for the archive to answer a recall, in milliseconds."),
      })
      .strict()
      .prefault({})
      .describe("The memory an assignment has."),
    rules: z.string().max(8000).optional().describe("Standing instructions for every assignment of this installation, put at the top of each brief before the person's own."),
    skills: z
      .object({
        enabled: z.boolean().default(true).describe("Give the coding agent skills at all. Off: it reads none, the product's, the person's and the repository's own."),
        ignored: z.array(nonEmpty()).default([]).describe("Names of skills the coding agent does not use, whichever tree they come from."),
      })
      .strict()
      .prefault({})
      .describe("The skills the coding agent may use."),
  })
  .strict();

// How this tenant's delegation behaves (LOR-606..616). Every field has a default, so a tenant that never mentions `dispatch:` gets the box-neutral behaviour, and every field carries a
// one-line description (`.describe`) so a settings screen can be generated from this schema.
export const DispatchSettingsSchema = z
  .object({
    // Removed (LOR-1111): omp is the only coding agent. A tenant file that names one of these three keys does not load.
    harnesses: z.any().optional().describe("Removed (LOR-1111): omp is the only coding agent, so there is no agent to enable, default or choose. A tenant file that names it does not load."),
    defaultHarness: z.any().optional().describe("Removed (LOR-1111): omp is the only coding agent, so there is no agent to enable, default or choose. A tenant file that names it does not load."),
    claudeConfigDir: z.any().optional().describe("Removed (LOR-1111): omp is the only coding agent, so there is no agent to enable, default or choose. A tenant file that names it does not load."),
    worktreeRoot: nonEmpty()
      .default("~/.local/state/agent-pickup/worktrees")
      .describe("Directory under which each run's git worktree is created, as <root>/<repo>/<name>."),
    repoRoots: z
      .array(nonEmpty())
      .min(1)
      .default(["~/projects"])
      .describe("Directories scanned (three levels deep) for git repositories a run can work in."),
    extraRepos: z
      .array(nonEmpty())
      .default([])
      .describe("Individual repository paths to offer in addition to the ones found under repoRoots."),
    repoHost: z
      .string()
      .regex(REPO_HOST_PATTERN, "a host name: lower-case letters, digits, dots and hyphens, no port")
      .optional()
      .describe("A GitHub Enterprise host the repositories of `repos` may be cloned from, besides github.com. Set by whoever runs the installation: a key saved for a repository is sent to this host and to github.com only."),
    repos: z
      .array(
        z
          .object({
            url: nonEmpty().describe("The repository's https address, https://<host>/<owner>/<repository>."),
            // LOR-813: kept in the shape only so the file that still names it fails to load with words that say what to do (the superRefine of `DispatchSettingsSchema`).
            credential: z.any().optional().describe("Removed (LOR-813): the GitHub App replaced a repository's own key. A tenant file that names it does not load."),
            roles: z
              .array(nonEmpty())
              .min(1)
              .optional()
              .describe("The roles whose members are offered this repository (`list_repos`, `dispatch_repo_task`): a declared role's name or `member`. Unset: every role. An administrator is always offered every shared repository."),
            // LOR-940: a personal repository. Its owners (emails) are the only people offered it, an administrator included; the entry goes with its last owner. Never together with `roles`.
            owners: z
              .array(z.string().trim().toLowerCase().email("a repository owner must be an email address"))
              .min(1)
              .optional()
              .describe("The people this repository is theirs alone: only they are offered it (`list_repos`, `dispatch_repo_task`), an administrator included. Set from Connections when a person adds a repository; never together with `roles`."),
          })
          .strict(),
      )
      .default([])
      .describe("Repositories the installation clones into the first of repoRoots and keeps fetched, added from the Settings area; each is offered to a run like any other repository."),
    // LOR-813: kept in the shape only so the file that still names it fails to load with words that say what to do (the superRefine below).
    github: z.any().optional().describe("Removed (LOR-813): each person connects their own GitHub to the installation's GitHub App from Settings. A tenant file that names it does not load."),
    branchPrefix: nonEmpty()
      .default("dispatch")
      .describe("Prefix of the branch each run works on, e.g. dispatch/lor-12."),
    // Removed (LOR-1120): a run never pushes but its own branch, whatever anyone chooses, and how it asks for approval is each person's own setting.
    protectedBranches: z.any().optional().describe("Removed (LOR-1120): a run pushes its own branch and no other, so there is no list of branches to protect. A tenant file that names it does not load."),
    askBeforeRisky: z.any().optional().describe("Removed (LOR-1120): how an assignment asks for approval is each person's own setting, and `dispatch.approval` is the one everybody starts from. A tenant file that names it does not load."),
    // LOR-1120: what a person's assignments ask for until they choose otherwise (`approval.mjs`). Each person's own choice, bounded by their role, replaces it field by field.
    approval: z
      .object({
        mode: z.enum(APPROVAL_MODES).default(DEFAULT_MODE).describe("The approval mode a person's assignments start from: always-ask-cached, always-ask, write or yolo (never ask)."),
        ask: z.array(nonEmpty().max(MAX_ENTRY_CHARS)).max(MAX_PATTERNS).default([...DEFAULT_ASK]).describe("Shell commands that always ask, whatever the mode; `*` is the only wildcard."),
        allow: z.array(nonEmpty().max(MAX_ENTRY_CHARS)).max(MAX_PATTERNS).default([]).describe("Shell commands that never ask (unless one of `ask` names them too); `*` is the only wildcard."),
        restrictedFolders: z.array(nonEmpty().max(MAX_ENTRY_CHARS)).max(MAX_FOLDERS).default([]).describe("Folders where every call asks, whatever the mode."),
      })
      .strict()
      .prefault({})
      .describe("How a person's assignments ask for approval until they choose otherwise in their own settings."),
    askTimeoutMinutes: z
      .number()
      .int()
      .min(1)
      .max(1440)
      .default(30)
      .describe("How long a run waits for the owner's answer to a permission question before treating it as a no."),
    sandbox: z.any().optional().describe("Removed (LOR-1127): every assignment runs in a container of the worker image, so there is no sandbox to choose. A tenant file that names it does not load."),
    eventsMaxBytes: z
      .number()
      .int()
      .min(65_536)
      .max(268_435_456)
      .default(8_388_608)
      .describe("How many bytes one run's typed event log may reach (its whole transcript: tool calls, thoughts, plans, diffs). Past it a `truncated` marker is written and only permission questions, usage and the final answer are kept."),
    maxLiveRuns: z
      .number()
      .int()
      .min(1)
      .max(16)
      .default(2)
      .describe("How many runs may be live at once on this machine."),
    linearTokenFile: nonEmpty()
      .optional()
      .describe("File holding the Linear API key runs use to read, move and comment on their issue; unset means runs have no issue tracker."),
    linearTeamId: nonEmpty()
      .optional()
      .describe("Id of the Linear team new issues are filed in (dispatch_create_issue); unset disables that tool."),
    linearInitiative: nonEmpty()
      .optional()
      .describe("Name of the Linear initiative whose open release project new issues default to (dispatch_create_issue); unset means the project must be named."),
    linearRepoLabel: nonEmpty()
      .optional()
      .describe("Name of the Linear `repo` label every new issue carries (dispatch_create_issue); unset disables that tool."),
    port: z
      .number()
      .int()
      .min(1)
      .max(65535)
      .default(8319)
      .describe("Loopback port the dispatch server listens on, and the one a worker's own channel connects to."),
    commitEmail: nonEmpty()
      .optional()
      .describe("Email a worker commits under (git user.email); unset means it uses the repository's own git identity."),
    commitName: nonEmpty()
      .optional()
      .describe("Name a worker commits under (git user.name), beside commitEmail: an agent's container has no git identity of its own."),
    setupCommands: z
      .record(z.string(), z.string())
      .prefault({})
      .describe("Per repository name, the command run in a fresh worktree before the agent starts (for example pnpm install); a repo not listed is detected from its lockfile."),
    agent: DispatchAgentSchema.prefault({}).describe("What the coding agent does in an assignment: its models by role, thinking level, memory, standing instructions and skills."),
  })
  .strict()
  .superRefine((d, ctx) => {
    if (d.sandbox !== undefined) ctx.addIssue({ code: "custom", path: ["sandbox"], message: "dispatch.sandbox was removed (LOR-1127): every assignment runs in a container of the worker image, so there is no sandbox to choose. Delete the key dispatch.sandbox from tenant.yaml." });
    for (const key of ["protectedBranches", "askBeforeRisky"]) {
      if (d[key] !== undefined) ctx.addIssue({ code: "custom", path: [key], message: `dispatch.${key} was removed (LOR-1120): a run pushes its own branch and no other, and how an assignment asks for approval is each person's own setting, started from dispatch.approval. Delete the key dispatch.${key} from tenant.yaml.` });
    }
    for (const key of ["harnesses", "defaultHarness", "claudeConfigDir"]) {
      if (d[key] !== undefined) ctx.addIssue({ code: "custom", path: [key], message: removedAgentKeyMessage(`dispatch.${key}`) });
    }
    // LOR-813: the two keys of the earlier connection (LOR-781) and of the per-repository keys (LOR-794) are gone, not migrated: a file that names one fails to load and says what to delete.
    if (d.github !== undefined) {
      ctx.addIssue({ code: "custom", path: ["github"], message: removedKeyMessage("dispatch.github", d.github?.credential) });
    }
    for (const [index, repo] of d.repos.entries()) {
      // LOR-940: a repository is shared with roles (or everyone) or owned by people, never both.
      if (repo.owners !== undefined && repo.roles !== undefined) {
        ctx.addIssue({ code: "custom", path: ["repos", index, "owners"], message: `dispatch.repos[${index}] has owners and roles: a repository is either shared with roles or owned by people, not both` });
      }
      if (repo.owners !== undefined && new Set(repo.owners).size !== repo.owners.length) {
        ctx.addIssue({ code: "custom", path: ["repos", index, "owners"], message: `dispatch.repos[${index}].owners names the same person twice` });
      }
      if (repo.credential !== undefined) {
        ctx.addIssue({ code: "custom", path: ["repos", index, "credential"], message: removedKeyMessage(`dispatch.repos[${index}].credential`, repo.credential) });
      }
    }
    // LOR-794: an address is judged by the one parser (https, GitHub or the configured host, `<host>/<owner>/<repo>`), and a repository's
    // folder is its name, so two cannot share one.
    const names = new Set();
    for (const [index, repo] of d.repos.entries()) {
      const parsed = parseRepoUrl(repo.url, { host: d.repoHost });
      if (!parsed.ok) {
        ctx.addIssue({ code: "custom", path: ["repos", index, "url"], message: `dispatch.repos[${index}].url: ${parsed.reason}` });
        continue;
      }
      if (names.has(parsed.name)) ctx.addIssue({ code: "custom", path: ["repos", index, "url"], message: `dispatch.repos[${index}] would be cloned into the folder "${parsed.name}", which another repository of the list already uses` });
      names.add(parsed.name);
    }
  });

export const TenantSchema = z
  .object({
    id: nonEmpty(),
    persona: PersonaSchema,
    // LOR-568: the person this deployment answers to, by the name the assistant uses for them in
    // the texts it writes to the voice and to their phone (`escalation/*`, via the phrasebook).
    // Optional: a tenant without it is addressed as "the owner", never by someone else's name.
    owner: z.object({ name: nonEmpty() }).strict().optional(),
    brand: BrandSchema,
    domain: nonEmpty(),
    // Other hostnames that serve the same head (a retired or alternate name the tunnel still routes to it). Optional.
    domainAliases: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.?$/, "a hostname is lower-case letters, digits, dots and hyphens")).default([]),
    locale: LocaleSchema,
    legal: LegalSchema,
    welcome: translatable(),
    // The line shown at the foot of the interface, naming the tenant and the product.
    // Rendered as `CUSTOM_FOOTER` in librechat.env (LOR-409), the fork's only live footer
    // path: `interfaceSchema` has no `customFooter` key and strips one from librechat.yaml.
    footer: translatable(),
    // The account menu's Help/FAQ link (LOR-409). Optional with no default on purpose: unset,
    // the `HELP_AND_FAQ_URL` block is dropped from the rendered env and the fork's own
    // `https://librechat.ai` stands. A tenant that wants the menu entry gone sets this to
    // `/`, the one value the client hides the entry for (AccountSettings.tsx's `hasHelpFaq`).
    helpUrl: nonEmpty().optional(),
    auth: AuthSchema,
    models: ModelsSchema,
    servers: z.array(ServerSchema),
    voices: z.array(VoiceSchema),
    features: FeaturesSchema,
    // ref -> path under the box's credentials directory for this tenant (an install-time
    // setting, `<clients dir>/<tenant id>/`), OR (LOR-372, for a credential whose real file
    // lives outside that flat layout, e.g. a sibling tenant's directory) `{ path: "<rel-to-clients-root>" }`. Names
    // and paths only, never a value: the loader rejects a file that carries a value instead
    // (see `CREDENTIAL_VALUE_PATTERN` above).
    credentials: z.record(z.string(), z.union([nonEmpty(), z.object({ path: nonEmpty() }).strict()])),
    // LOR-975: the keys a paired machine reads through the head, by name (`SecretSchema`). Optional: an installation that grants none has none.
    secrets: z.record(z.string().regex(SECRET_NAME, "a secret is named in lowercase letters, digits and hyphens"), SecretSchema).optional(),
    // How long the escalation service keeps the gates it holds (`packages/harness-local/gate-broker.mjs`):
    // a question nobody answers is closed as expired after `pendingTtlHours`, an answered one is
    // deleted after `resolvedTtlDays`. Defaults keep an existing tenant file loading unchanged.
    gates: z
      .object({
        pendingTtlHours: z.number().int().min(1).max(720).default(48).describe("Hours before an unanswered question is closed as expired."),
        resolvedTtlDays: z.number().int().min(1).max(365).default(7).describe("Days an answered question is kept before it is deleted."),
      })
      .strict()
      .prefault({}),
    // LOR-606..616: the settings of the coding-agent runs (`features.dispatch`).
    dispatch: DispatchSettingsSchema.prefault({}),
    // LOR-529: required when `features.browser` is on (checked by `checkContainerBrowser`):
    // a client voice's Chrome in a hardened container of its own, see docs/servers/browser-container.md.
    containerBrowser: ContainerBrowserSchema.optional(),
    // The credentials the coding agents run with. Optional; see `compose-profile.mjs`.
    containerHarness: ContainerHarnessSchema.optional(),
    // v6 (LOR-413/414, LOR-1126): the deploy profile, `compose` and nothing else. `.prefault({})` so a tenant file with no `deploy:` block parses as `{ profile: "compose" }`.
    deploy: DeploySchema.prefault({}),
    // LOR-405: the tokens->userId map render-env.mjs renders for the fork's inbox push route.
    // Optional, same as a tenant with `features.inboxPush: false` and no dispatch layer next
    // to it: no senders configured, the route answers 503.
    inbox: InboxSchema.optional(),
    // LOR-421: how long conversations survive, rendered into `interface` by
    // `render-librechat.mjs`. Optional with no default on purpose: LibreChat's own default is
    // `retentionMode: temporary` and 720 hours (data-provider/src/config.ts:2009 and
    // packages/data-schemas/src/utils/tempChatRetention.ts:8 in the fork), and a tenant that
    // has not decided anything should get that default from the fork rather than have an
    // unchosen decision written into its rendered config. The renderer only emits the lines
    // when this is set.
    retention: RetentionSchema.optional(),
    // LOR-768: what the install's memory exposes beyond the head; off unless set (`compose-profile.mjs`).
    memory: MemorySchema.optional(),
    // LOR-419: the per-user credit cap. Optional: a tenant that leaves it unset gets no
    // `balance:` block in the rendered `librechat.yaml`, which is LibreChat's own "balance
    // off" default (`packages/data-provider/src/config.ts:2512`). A single-owner tenant leaves it unset
    // on purpose: its cost ceiling is `features.budgetGuard`'s job (LOR-396), not a
    // credit cap's.
    spend: SpendSchema.optional(),
    // LOR-418: the tenant's own roles (names, per-feature grants, admin capabilities, member
    // emails). `.default([])` so every tenant file that predates the field keeps loading with
    // no roles, exactly the shape a `sync-roles` run interprets as "nothing to assert".
    roles: z.array(RoleSchema).default([]),
    // LOR-634: the Settings service (`features.settings`).
    settings: SettingsSchema.prefault({}),
    // LOR-637..639: users, roles and what each may do.
    access: AccessSchema,
    // LOR-497: the self-learning skills service's own settings. Present exactly when
    // `features.skills` is on (the refinement below enforces both directions).
    skills: SkillsSchema.optional(),
    // LOR-617: the Artifacts page's own settings; used only with `features.artifacts`.
    artifacts: ArtifactsSchema.prefault({}),
    // The browser panel's settings; read only where `features.browserPanel` is on, defaults otherwise.
    browserPanel: BrowserPanelSchema.prefault({}),
    // LOR-762: the quick prompts' settings; read only where `features.quickPrompts` is on, defaults otherwise.
    quickPrompts: QuickPromptsSchema.prefault({}),
    // LOR-630: which of the product's skill trees the head and the dispatched workers load; defaults load all of them.
    skillTrees: SkillTreesSchema.prefault({}),
  })
  .strict()
  .superRefine((tenant, ctx) => {
    const serverNames = new Set(tenant.servers.map((s) => s.name));
    const credentialRefs = new Set(Object.keys(tenant.credentials));
    // LOR-1125: a role of the coding agent names a model the installation lists and the agent can reach, or the file does not load (the agent would silently choose another).
    for (const { path, message } of ompModelProblems(tenant)) ctx.addIssue({ code: "custom", path, message });
    // LOR-781: the roles a repository is offered to are roles of this tenant (or the built-in member role).
    for (const [index, repo] of tenant.dispatch.repos.entries()) {
      const known = new Set(["member", ...tenant.roles.filter((role) => !role.admin).map((role) => role.name)]);
      for (const name of repo.roles ?? []) {
        if (!known.has(name)) ctx.addIssue({ code: "custom", path: ["dispatch", "repos", index, "roles"], message: `dispatch.repos[${index}] is offered to "${name}", which is not a role of this tenant (or the built-in "member")` });
      }
    }

    // LOR-975, LOR-1147: a secret is one credential or one file of its own, a file stays under the credentials folder and no two share one; its class, roles and grants are consistent (`secret-schema.mjs`).
    const secretFiles = new Map();
    const secretRoles = new Set(["admin", "member", ...tenant.roles.map((role) => role.name)]);
    for (const [name, secret] of Object.entries(tenant.secrets ?? {})) {
      for (const { path, message } of entryProblems(name, secret, { credentialRefs, roleNames: secretRoles })) ctx.addIssue({ code: "custom", path: ["secrets", name, ...path], message });
      if (secret.file !== undefined) {
        const clash = secretFiles.get(secret.file);
        if (clash !== undefined) ctx.addIssue({ code: "custom", path: ["secrets", name, "file"], message: `secrets "${clash}" and "${name}" share the file ${secret.file}; a secret has a file of its own` });
        secretFiles.set(secret.file, name);
      }
    }

    for (const [ref, value] of Object.entries(tenant.credentials)) {
      const relPath = typeof value === "string" ? value : value.path;
      if (hasParentTraversal(relPath)) {
        ctx.addIssue({
          code: "custom",
          path: ["credentials", ref],
          message: `credential "${ref}" ref "${relPath}" contains ".." and would resolve outside the credential root`,
        });
      }
    }

    // LOR-698: every provider's credential is a name in `credentials`, and every model reference (a voice's model, a routing
    // entry, the title model) names a provider this tenant declares and a model that provider lists.
    for (const [index, provider] of tenant.models.providers.entries()) {
      const name = credentialOf(provider);
      if (name !== null && !credentialRefs.has(name)) {
        ctx.addIssue({
          code: "custom",
          path: ["models", "providers", index, "credential"],
          message: `provider "${provider.id}" (${provider.kind}) uses credential "${name}", which is not in credentials`,
        });
      }
    }
    const checkModelRef = (ref, path, label) => {
      const parts = splitModelRef(ref);
      if (!parts) {
        ctx.addIssue({ code: "custom", path, message: `${label} "${ref}" is not a model reference: write <provider id>/<model id>` });
        return;
      }
      const provider = tenant.models.providers.find((entry) => entry.id === parts.providerId);
      if (!provider) {
        ctx.addIssue({ code: "custom", path, message: `${label} "${ref}" names provider "${parts.providerId}", which models.providers does not declare` });
      } else if (!provider.models.some((model) => model.id === parts.modelId)) {
        ctx.addIssue({ code: "custom", path, message: `${label} "${ref}" names model "${parts.modelId}", which provider "${provider.id}" does not list` });
      }
    };
    for (const [key, ref] of Object.entries(tenant.models.routing)) checkModelRef(ref, ["models", "routing", key], `routing.${key}`);
    // The internal services (`models.services.<id>.model`): each model is one a provider lists; the research model must sit on a kind whose
    // own search tool the websearch service can call (LOR-721, `NATIVE_SEARCH_KINDS`: an API key, or a plan through the proxy).
    for (const [id, service] of Object.entries(tenant.models.services)) {
      checkModelRef(service.model, ["models", "services", id, "model"], `services.${id}.model`);
    }
    if (tenant.models.services.research) {
      const researchProvider = providerOfRef(tenant, tenant.models.services.research.model);
      if (researchProvider && !NATIVE_SEARCH_KINDS.includes(researchProvider.kind)) {
        ctx.addIssue({ code: "custom", path: ["models", "services", "research", "model"], message: `services.research needs a model on a provider with a native search tool the service can call (${NATIVE_SEARCH_KINDS.join(", ")}); "${researchProvider.id}" is ${researchProvider.kind}` });
      }
    }
    for (const [index, voice] of tenant.voices.entries()) checkModelRef(voice.model, ["voices", index, "model"], `voice "${voice.id}" model`);
    // LOR-699: what a role (and the member role) may pick is a model a provider lists, like every other reference.
    for (const [index, role] of tenant.roles.entries()) for (const [at, ref] of role.models.entries()) checkModelRef(ref, ["roles", index, "models", at], `role "${role.name}" models`);
    for (const [at, ref] of tenant.access.member.models.entries()) checkModelRef(ref, ["access", "member", "models", at], "member models");
    // LOR-835: a key's grants to a role name a declared role (or the built-in member role).
    const roleNames = new Set(["member", ...tenant.roles.map((role) => role.name)]);
    for (const [index, provider] of tenant.models.providers.entries()) {
      for (const [at, grant] of (provider.grants ?? []).entries()) {
        if (whoKind(grant.who) === "role" && !roleNames.has(roleNameOf(grant.who))) ctx.addIssue({ code: "custom", path: ["models", "providers", index, "grants", at, "who"], message: `provider "${provider.id}" grants to "${grant.who}", but no role is called "${roleNameOf(grant.who)}"` });
      }
    }
    // LOR-1111: the per-role list of coding agents is gone, not migrated: a file that names one fails to load and says what to delete.
    for (const [index, role] of tenant.roles.entries()) for (const key of ["agents", "defaultAgent"]) if (role[key] !== undefined) ctx.addIssue({ code: "custom", path: ["roles", index, key], message: removedAgentKeyMessage(`roles[${index}].${key}`) });
    for (const key of ["agents", "defaultAgent"]) if (tenant.access.member[key] !== undefined) ctx.addIssue({ code: "custom", path: ["access", "member", key], message: removedAgentKeyMessage(`access.member.${key}`) });
    const paletteHues = new Set(Object.keys(tenant.brand.palette));

    if (!paletteHues.has(tenant.brand.mark.hue)) {
      ctx.addIssue({
        code: "custom",
        path: ["brand", "mark", "hue"],
        message: `brand.mark references undefined palette hue "${tenant.brand.mark.hue}"`,
      });
    }

    // LOR-400: the two provider refs are enforced by the schema itself, so a fixture missing
    // either fails to load naming both, instead of a runtime OIDC 500 the first time someone
    // tries to sign in.
    if (tenant.auth.kind === "google-sso") {
      const missing = GOOGLE_SSO_CREDENTIAL_REFS.filter((ref) => !credentialRefs.has(ref));
      if (missing.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["credentials"],
          message: `auth.kind "google-sso" requires credentials ${GOOGLE_SSO_CREDENTIAL_REFS.map((ref) => `"${ref}"`).join(" and ")} (missing ${missing.map((ref) => `"${ref}"`).join(", ")})`,
        });
      }
    }

    // The browser panel reads each profile's own debugging port, so it means nothing without a browser mount; a picture is kept
    // only after the escalation service says no person holds the profile; and "take control" goes through the dispatch server's
    // head surface, so without dispatch the button would be offered and could not work.
    if (tenant.features.browserPanel && !(tenant.features.browser && tenant.features.escalation && tenant.features.dispatch)) {
      ctx.addIssue({
        code: "custom",
        path: ["features", "browserPanel"],
        message: "features.browserPanel requires features.browser, features.escalation and features.dispatch: the panel reads the browser mounts' profiles, a picture is kept only after the escalation service says no person holds the profile, and \"take control\" is started through the dispatch server's head surface",
      });
    }
    // A `subscription` provider renders an endpoint at the subscription proxy: without the container that endpoint answers nothing and
    // every message of its voices fails.
    if (!tenant.features.subscriptionProxy && tenant.models.providers.some((provider) => provider.kind === "subscription")) {
      ctx.addIssue({
        code: "custom",
        path: ["features", "subscriptionProxy"],
        message: "a subscription provider needs features.subscriptionProxy: the provider's endpoint is served by the subscription proxy (docs/servers/subscription-proxy.md)",
      });
    }
    checkHosted(tenant, ctx);
    checkAccess(tenant, ctx);
    checkMemory(tenant, ctx);
    checkHandoffMounts(tenant, ctx);
    for (const mount of Object.keys(tenant.browserPanel.pictures)) {
      if (!isBrowserMount(mount) || !serverNames.has(mount)) {
        ctx.addIssue({
          code: "custom",
          path: ["browserPanel", "pictures", mount],
          message: `browserPanel.pictures names "${mount}", which is not a browser mount of this tenant (a server named \`browser\` or \`browser-<profile>\`)`,
        });
      }
    }

    for (const [index, server] of tenant.servers.entries()) {
      const auth = server.auth;
      // LOR-411: `oauth-user` names the SERVER-side Google client, and both refs are required
      // by that arm of the union, so they resolve here exactly like the optional pair on
      // `oauth`: an undefined ref fails the load naming the server, never a container that
      // exits at boot on an empty GOOGLE_OAUTH_CLIENT_ID.
      const refs = auth.kind === "header" ? [auth.ref] : auth.kind === "oauth" || auth.kind === "oauth-user" ? [auth.clientIdRef, auth.clientSecretRef].filter(Boolean) : [];
      for (const ref of refs) {
        if (!credentialRefs.has(ref)) {
          ctx.addIssue({
            code: "custom",
            path: ["servers", index, "auth"],
            message: `server "${server.name}" references undefined credential "${ref}"`,
          });
        }
      }
      for (const [variable, ref] of Object.entries(server.transport.kind === "stdio" ? (server.transport.env ?? {}) : {})) {
        if (!credentialRefs.has(ref)) {
          ctx.addIssue({
            code: "custom",
            path: ["servers", index, "transport", "env", variable],
            message: `server "${server.name}" env ${variable} references undefined credential "${ref}"`,
          });
        }
      }
    }

    for (const [index, sender] of (tenant.inbox?.senders ?? []).entries()) {
      if (!credentialRefs.has(sender.tokenRef)) {
        ctx.addIssue({
          code: "custom",
          path: ["inbox", "senders", index, "tokenRef"],
          message: `inbox sender "${sender.name}" references undefined credential "${sender.tokenRef}"`,
        });
      }
    }

    // LOR-571: every translatable field names only languages the tenant supports and holds the
    // default language. The legal files of the map form sit where the pages are served from, so a
    // renderer never has to guess a path.
    const reportText = (path, message) => ctx.addIssue({ code: "custom", path, message });
    const checkText = (value, path) => checkTextMap(value, tenant.locale, path, reportText);
    checkText(tenant.welcome, ["welcome"]);
    checkText(tenant.footer, ["footer"]);
    for (const [index, server] of tenant.servers.entries()) {
      if (server.title === undefined) continue;
      checkText(server.title, ["servers", index, "title"]);
      for (const text of textsOf(tenant, server.title).values()) {
        if (typeof text === "string" && !SERVER_TITLE.test(text)) {
          reportText(["servers", index, "title"], `"${text}" must start with a letter or digit and hold only letters, digits, spaces, hyphens and apostrophes (the head's own rule for an MCP server title)`);
        }
      }
    }
    for (const [expression, words] of Object.entries(tenant.persona.personality.statusWords)) {
      checkText(words, ["persona", "personality", "statusWords", expression]);
    }
    checkText(tenant.brand.pwa.name, ["brand", "pwa", "name"]);
    checkText(tenant.brand.pwa.shortName, ["brand", "pwa", "shortName"]);
    checkText(tenant.brand.pwa.description, ["brand", "pwa", "description"]);
    for (const [index, voice] of tenant.voices.entries()) {
      checkText(voice.label, ["voices", index, "label"]);
      checkText(voice.description, ["voices", index, "description"]);
    }
    for (const kind of ["privacy", "terms"]) {
      const files = tenant.legal[kind];
      checkText(files, ["legal", kind]);
      if (typeof files === "string") continue;
      for (const [tag, file] of Object.entries(files)) {
        if (file !== `legal/${tag}/${kind}.md`) {
          reportText(["legal", kind, tag], `must be "legal/${tag}/${kind}.md" (one directory per language)`);
        }
      }
    }

    for (const [index, voice] of tenant.voices.entries()) {
      if (!paletteHues.has(voice.avatar.hue)) {
        ctx.addIssue({
          code: "custom",
          path: ["voices", index, "avatar", "hue"],
          message: `voice "${voice.id}" avatar references undefined palette hue "${voice.avatar.hue}"`,
        });
      }
      for (const name of voice.servers) {
        if (!serverNames.has(name)) {
          ctx.addIssue({
            code: "custom",
            path: ["voices", index, "servers"],
            message: `voice "${voice.id}" mounts undefined server "${name}"`,
          });
        }
        const mounted = tenant.servers.find((server) => server.name === name);
        const gatingFeature = mounted ? featureOf(mounted) : SERVER_FEATURE[name];
        if (gatingFeature && tenant.features[gatingFeature] === false) {
          ctx.addIssue({
            code: "custom",
            path: ["voices", index, "servers"],
            message: `voice "${voice.id}" mounts server "${name}" whose feature "${gatingFeature}" is off`,
          });
        }
      }
      for (const name of [...Object.keys(voice.deny), ...Object.keys(voice.keep)]) {
        if (!serverNames.has(name)) {
          ctx.addIssue({
            code: "custom",
            path: ["voices", index],
            message: `voice "${voice.id}" names undefined server "${name}" in deny/keep`,
          });
        }
      }
      for (const child of voice.subagents?.childVoices ?? []) {
        const found = tenant.voices.find((v) => v.id === child);
        if (!found) {
          ctx.addIssue({
            code: "custom",
            path: ["voices", index, "subagents", "childVoices"],
            message: `voice "${voice.id}" names undefined child voice "${child}"`,
          });
        } else if (found.owner && found.owner !== voice.owner) {
          ctx.addIssue({
            code: "custom",
            path: ["voices", index, "subagents", "childVoices"],
            message: `voice "${voice.id}" names child voice "${child}", which belongs to ${found.owner}: only a voice of the same person may spawn it`,
          });
        }
      }
      // LOR-1122: a voice of one person mounts that person's servers and the installation's own services only. A server of one person on a shared voice stays what it was (LOR-838): the owner's gate (`canUseConnector`) decides who reaches it.
      for (const name of voice.servers) {
        const mounted = tenant.servers.find((server) => server.name === name);
        if (!mounted) continue;
        if (voice.owner && mounted.owner !== voice.owner && serviceGate(mounted) === null) {
          ctx.addIssue({
            code: "custom",
            path: ["voices", index, "servers"],
            message: `voice "${voice.id}" belongs to ${voice.owner} and mounts "${name}", which ${mounted.owner ? `belongs to ${mounted.owner}` : "is shared"}: a personal voice mounts servers owned by the same person or the installation's own services only`,
          });
        }
      }
    }
    // LOR-630: `skillTrees.voices` names voices the tenant has.
    {
      const voiceIds = new Set(tenant.voices.map((v) => v.id));
      for (const [i, voice] of (tenant.skillTrees.voices ?? []).entries()) {
        if (!voiceIds.has(voice)) {
          ctx.addIssue({ code: "custom", path: ["skillTrees", "voices", i], message: `skillTrees.voices names undefined voice "${voice}"` });
        }
      }
    }
    // LOR-497: the skills service needs somewhere to keep the repo, a token for its own MCP
    // server, and voices that exist for its groups and its `skills` mount.
    if (tenant.features.skills) {
      if (!tenant.skills) {
        ctx.addIssue({ code: "custom", path: ["skills"], message: "features.skills requires a `skills` block naming the repo" });
      }
      if (!credentialRefs.has("SKILLS_API_KEY")) {
        ctx.addIssue({ code: "custom", path: ["credentials"], message: 'features.skills requires the credential "SKILLS_API_KEY" (the bearer token of the skills MCP server)' });
      }
    } else if (tenant.skills) {
      ctx.addIssue({ code: "custom", path: ["skills"], message: "a `skills` block is set but features.skills is off" });
    }
    // LOR-560: both services run once per inbox sender, so each needs at least one sender to post as.
    for (const flag of ["routineNotify", "watch"]) {
      if (!tenant.features[flag]) continue;
      if (!(tenant.inbox?.senders?.length > 0)) {
        ctx.addIssue({ code: "custom", path: ["features", flag], message: `features.${flag} requires an inbox.senders entry to post as` });
      }
    }
    if (tenant.features.watch) {
      if (!credentialRefs.has("WATCH_API_KEY")) {
        ctx.addIssue({ code: "custom", path: ["credentials"], message: 'features.watch requires the credential "WATCH_API_KEY" (the bearer token of the watch MCP server)' });
      }
      const watch = tenant.servers.find((s) => s.name === "watch");
      if (!watch) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'features.watch requires a server named "watch" (its loopback URL is the port the unit binds)' });
      } else if (!loopbackServerPort(watch)) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'server "watch" must be streamable-http on http://127.0.0.1:<port>/mcp, the only address the unit binds' });
      } else if (watch.auth.kind !== "header" || watch.auth.ref !== "WATCH_API_KEY" || watch.healthcheck?.tool !== "watch_list") {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'server "watch" must use header auth with ref WATCH_API_KEY and healthcheck tool watch_list, so doctor can prove it with a real call' });
      } else {
        for (const tool of ["create", "delete"]) {
          if (!watch.writeTools.includes(tool)) {
            ctx.addIssue({ code: "custom", path: ["servers"], message: `server "watch" must list "${tool}" in writeTools: it makes the box fetch URLs on the owner's behalf, so it needs the approval card` });
          }
        }
      }
    }
    if (tenant.features.pages) {
      if (!credentialRefs.has("PAGES_API_KEY")) {
        ctx.addIssue({ code: "custom", path: ["credentials"], message: 'features.pages requires the credential "PAGES_API_KEY" (the bearer token of the pages MCP server)' });
      }
      const pages = tenant.servers.find((s) => s.name === "pages");
      if (!pages) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'features.pages requires a server named "pages" (its loopback URL is the port the unit binds)' });
      } else if (!loopbackServerPort(pages)) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'server "pages" must be streamable-http on http://127.0.0.1:<port>/mcp, the only address the unit binds' });
      } else if (pages.auth.kind !== "header" || pages.auth.ref !== "PAGES_API_KEY" || pages.healthcheck?.tool !== "page_list") {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'server "pages" must use header auth with ref PAGES_API_KEY and healthcheck tool page_list, so doctor can prove it with a real call' });
      } else {
        // The tool names are `page_*`, which does not start with the server name `pages_`, so the
        // head keeps them whole when it builds the approval key (`page_edit_mcp_pages`).
        for (const tool of PAGES_WRITE_TOOLS) {
          if (!pages.writeTools.includes(tool)) {
            ctx.addIssue({ code: "custom", path: ["servers"], message: `server "pages" must list "${tool}" in writeTools: it changes the owner's saved documents, so it needs the approval card` });
          }
        }
      }
    }
    // LOR-649: the artifacts service. Its own block, like the two above.
    if (tenant.features.artifacts) {
      if (!credentialRefs.has(ARTIFACTS_CREDENTIAL)) {
        ctx.addIssue({ code: "custom", path: ["credentials"], message: `features.artifacts requires the credential "${ARTIFACTS_CREDENTIAL}" (the bearer token of the artifacts service)` });
      }
      const artifacts = tenant.servers.find((s) => s.name === "artifacts");
      if (!artifacts) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'features.artifacts requires a server named "artifacts" (its loopback URL is the port the unit binds)' });
      } else if (!loopbackServerPort(artifacts)) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'server "artifacts" must be streamable-http on http://127.0.0.1:<port>/mcp, the only address the unit binds' });
      } else if (artifacts.auth.kind !== "header" || artifacts.auth.ref !== ARTIFACTS_CREDENTIAL || artifacts.healthcheck?.tool !== "list_artifacts") {
        ctx.addIssue({ code: "custom", path: ["servers"], message: `server "artifacts" must use header auth with ref ${ARTIFACTS_CREDENTIAL} and healthcheck tool list_artifacts, so doctor can prove it with a real call` });
      } else {
        for (const tool of ARTIFACTS_WRITE_TOOLS) {
          if (!artifacts.writeTools.includes(tool)) {
            ctx.addIssue({ code: "custom", path: ["servers"], message: `server "artifacts" must list "${tool}" in writeTools: it deletes what the owner was shown, so it needs the approval card` });
          }
        }
      }
    }
    // LOR-634: the Settings service's bearer, the key the head sends it.
    if (tenant.features.settings && !credentialRefs.has(SETTINGS_CREDENTIAL)) {
      ctx.addIssue({ code: "custom", path: ["credentials"], message: `features.settings requires the credential "${SETTINGS_CREDENTIAL}" (the key the head sends the Settings service)` });
    }
    checkRoles(tenant, ctx);
  })
  .superRefine(checkContainerBrowser)
  .superRefine(checkComposeProfile);

/** @typedef {z.infer<typeof TenantSchema>} Tenant */

// Values a tenant file written for an earlier release still carries. They are refused with the rename
// rather than accepted as an alias (a second spelling would live forever) or left to a bare enum error.
const RENAMED_VALUES = [
  { path: "brand.mark.glyph", from: "vera", to: "check" },
  { path: "voices[].avatar.glyph", from: "vera", to: "check" },
];

function renamedValues(parsed) {
  const found = [];
  const at = (obj, keys) => keys.reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), obj);
  for (const { path, from, to } of RENAMED_VALUES) {
    if (path.includes("[]")) {
      const [list, ...rest] = path.split("[].");
      const items = at(parsed, list.split("."));
      (Array.isArray(items) ? items : []).forEach((item, i) => {
        if (at(item, rest.join(".").split(".")) === from) found.push({ path: `${list}[${i}].${rest.join(".")}`, from, to });
      });
    } else if (at(parsed, path.split(".")) === from) {
      found.push({ path, from, to });
    }
  }
  return found;
}

/**
 * Reads and validates `<dir>/tenant.yaml`.
 *
 * @param {string} dir - the tenant directory, e.g. `tenants/acme`.
 * @returns {Tenant}
 */
export function loadTenant(dir) {
  const filePath = join(dir, "tenant.yaml");

  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(`tenant.yaml: ${filePath} could not be read (${err.code ?? err.message})`);
  }
  return parseTenantText(raw, filePath);
}

/**
 * Validates the text of a `tenant.yaml` exactly as `loadTenant` does, without reading a file: what the Settings
 * service runs on a change before it writes anything. `label` names the file in the messages.
 *
 * @param {string} raw - the YAML text.
 * @param {string} [label] - what to call it in an error (a path).
 * @returns {Tenant}
 */
export function parseTenantText(raw, label = "tenant.yaml") {
  const filePath = label;

  if (CREDENTIAL_VALUE_PATTERN.test(raw)) {
    throw new Error(`tenant.yaml: ${filePath} contains a credential-shaped value; only a credential NAME or path is allowed here, never the value itself`);
  }

  let parsed;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    throw new Error(`tenant.yaml: ${filePath} is not valid YAML (${err.message})`);
  }

  if (parsed && typeof parsed === "object" && parsed.features && typeof parsed.features === "object" && "adminPanel" in parsed.features) {
    throw new Error(`tenant.yaml: ${filePath} features.adminPanel: the LibreChat admin panel was removed (the head's Settings area replaces it); delete the line and the ADMIN_PANEL_SESSION_SECRET credential`);
  }

  const renamed = renamedValues(parsed);
  if (renamed.length) {
    throw new Error(renamed.map((r) => `tenant.yaml: ${filePath} ${r.path}: "${r.from}" was renamed "${r.to}"; edit the tenant file (the tenants repository and the code that reads it change in the same step)`).join("\n"));
  }

  // retired (LOR-673, LOR-674): `features.answerFromHead` and `gates.publicUrl` are accepted and dropped, so a tenant file that
  // still names them loads: the head's own question path is the only one, and there is no gate page left to serve on a public
  // hostname. Delete the lines when convenient.
  if (parsed && typeof parsed === "object") {
    if (parsed.features && typeof parsed.features === "object") delete parsed.features.answerFromHead;
    if (parsed.gates && typeof parsed.gates === "object") delete parsed.gates.publicUrl;
  }
  // retired (LOR-920): the prompt's rules and profile are each person's own always-on files in their library, so `rulesFile`,
  // `profileFile` and `corpus` no longer name anything the render reads. A file that still names them loads with a warning
  // (LOR-925 turns the warning into a refusal), and what it named is kept on `tenant.retiredFiles` for the skills service's one-time
  // copy of the two prompt files into the owner's library (`packages/skills/migrate-libraries.mjs`).
  const retiredFiles = {};
  if (parsed && typeof parsed === "object") {
    for (const field of Object.keys(RETIRED_PROMPT_FIELDS)) {
      if (typeof parsed[field] === "string") retiredFiles[field] = parsed[field];
      if (field in parsed) {
        delete parsed[field];
        const note = `tenant.yaml: ${filePath} ${field}: ${RETIRED_PROMPT_FIELDS[field]}`;
        if (!WARNED.has(note)) {
          WARNED.add(note);
          console.warn(`${note}; delete the line (a later release refuses a tenant file that still names it, LOR-925)`);
        }
      }
    }
    // `skills.groups` (voices that might share a skill without asking) has no effect since the libraries: warned and dropped the same way.
    if (parsed.skills && typeof parsed.skills === "object" && "groups" in parsed.skills) {
      delete parsed.skills.groups;
      const note = `tenant.yaml: ${filePath} skills.groups: it no longer has any effect, a skill is for the voices it names and only its person widens that`;
      if (!WARNED.has(note)) {
        WARNED.add(note);
        console.warn(`${note}; delete the line (a later release refuses a tenant file that still names it, LOR-925)`);
      }
    }
  }
  const result = TenantSchema.safeParse(parsed, { error: fieldMessage });
  if (!result.success) {
    const issues = withoutShadowedIssues(result.error.issues);
    const messages = issues.map((issue) => `tenant.yaml: ${filePath} ${issue.path.join(".") || "<root>"}: ${issue.message}`);
    // `issues` is what a caller that shows the problems field by field (the Settings service) reads.
    throw Object.assign(new Error(messages.join("\n")), { issues: issues.map((issue) => ({ path: issue.path, message: issue.message })) });
  }

  // Not enumerable, so a copy of the tenant (a serialisation, a spread) is the tenant the schema describes.
  Object.defineProperty(result.data, "retiredFiles", { value: Object.freeze(retiredFiles), enumerable: false });
  return result.data;
}

/** The fields the render no longer reads, and what to tell a tenant file that still names one (each warning is given once per file and field). */
const RETIRED_PROMPT_FIELDS = Object.freeze({
  rulesFile: "the rules moved into the owner's library (rules/rules.md); the skills service copied this file there when it started",
  profileFile: "the profile moved into the owner's library (rules/profile.md); the skills service copied this file there when it started",
  corpus: "the corpus is no longer read: the prompt's rules and profile come from each person's own library",
});
const WARNED = new Set();
