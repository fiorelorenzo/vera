// The tenant schema and loader. Everything that used to be a constant in
// sync-agents.mjs (`VOICE_OF`, `DENY`, `KEEP`, `EAGER_CEILING`, `VOICES`), the
// `mcpServers` block in librechat.yaml, and `APP_TITLE` in the env file becomes one file per
// tenant: `tenants/<id>/tenant.yaml`. A second tenant is a second file, not a second copy of
// 1,100 lines. `EXPECT` (measured tool counts/costs) is the one exception: it has
// its own `tenants/<id>/measurements.json` instead, since it is data the sync writes back
// (`--record`), not data a person authors.
//
// `.strict()` on every object below on purpose: a typo'd key (`chatMneu`, `ceilling`) fails
// loudly here instead of being silently ignored the way it would be under `require("yaml")`
// plus a duck-typed reader.
//
// Field shapes are traced 1:1 to today's `src/render/sync-agents.mjs` and
// `deploy/compose/librechat.yaml` (the mechanical swap reads THIS instead of
// those constants):
//   - `servers[]`            <- the `mcpServers:` block (name, transport, auth, chatMenu, timeout)
//   - `voices[].servers`     <- `VOICE_OF` inverted (server -> voices becomes voice -> servers)
//   - `voices[].deny`        <- `DENY` (per server, scoped to the servers this voice mounts)
//   - `voices[].keep`        <- `KEEP` (only the memory server uses this today)
//   - `voices[].eager`       <- `ALWAYS_LOADED`, filtered to what this voice mounts
//   - `voices[].ceiling`     <- `EAGER_CEILING`
//   - `voices[].subagents`   <- `childVoices` / `allowSelf` on the `chat` entry in `VOICES`
//   - `voices[].softDefault` <- `softDefault` on the same `VOICES` entries
//   - `models.defaults`      <- `MAX_CONTEXT`/`MAX_OUTPUT`, hardcoded before, homed here
import { isCodeReaderService, isCodeService, isDesktopService, isPlanningService } from "./service-servers.mjs";
import { isOwnVoice } from "./own-voice.mjs";
import { teamsRefusalOf } from "../install/update/teams.mjs";
import { parseTarget } from "../services/websearch/url-guard.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parse as parseYaml } from "yaml";
import { enumMessage, fieldMessage, withoutShadowedIssues } from "../shared/zod-messages.mjs";
import { toolPatternToRegex } from "../shared/tool-pattern.mjs";
import { RESERVED_PORTS } from "../install/lazy-services.mjs";
import { applyModelDefaults } from "../providers/model-jobs.mjs";
import { RETIRED_FIELDS, dropIgnored, findRetired, retiredMessage } from "./retired-fields.mjs";
import { CLIENT_LOCALES, normalizeClientLocale } from "../render/client-locales.mjs";
import { checkTextMap, textsOf } from "../render/tenant-text.mjs";
import { FACE_EXPRESSIONS } from "../render/brand/face.mjs";
import { CHARACTERS, CHARACTER_ACCESSORIES, CHARACTER_COLORS, CHARACTER_IDS, FACE_STYLES, ROOT_CHARACTER_IDS } from "./characters.mjs";
import { rootVoiceOf } from "./face-config.mjs";
import { KEPT_LEVELS, LEVELS, MAX_OUTSIDE_DAYS, VOICE_LEVELS } from "./outside.mjs";
import { DEFAULT_PERSONALITY, PERSONALITY_TRAITS_MAX } from "../render/personality.mjs";
import { DEFAULT_NEVER_PICTURE_HOSTS, DEFAULT_NEVER_PICTURE_WORDS, HOST_PATTERN } from "./browser-live.mjs";
import { isBrowserMount } from "../../guard/gated-tools.mjs";
import { isOwnService, serviceGate } from "./service-servers.mjs";
import { HANDOFF_TOOLS_FLAG, WORKSPACE_TOOLS_FLAG, offersHandoff, profileOfMount, writesWorkspaceFlag } from "../services/browser-broker/profile-mount.mjs";
import { CAPABILITIES, SECTIONS, AGENT_MODES, ALL as SCOPE_ALL } from "./capabilities.mjs";
import { SECRET_NAME, SecretSchema, entryProblems } from "../secrets/secret-schema.mjs";
import { ACCOUNT_ID, CREDENTIAL_FILE_NAME, GWS_USER_SERVER_PORT, OPENWA_PORT, TELEGRAM_PORT, hostedOf, portOf } from "./hosted-servers.mjs";
import { unpinnedStdioPackage } from "../shared/stdio-pin.mjs";
import { BEDROCK_CREDENTIAL_NAME, FORBIDDEN_HEAD_AWS } from "../secrets/bedrock-credentials.mjs";
import { ATTESTABLE_KINDS, RESIDENCY_VALUES, residencyIssues } from "../providers/residency.mjs";
import { anyVoiceMakesPictures, pictureRoutes, takesPictureModel } from "../providers/picture-routes.mjs";
import { KIND_SPEC, NATIVE_SEARCH_KINDS, PROVIDER_ID_PATTERN, PROVIDER_KINDS, RESERVED_ENDPOINT_NAMES, SUBSCRIPTION_SERVICES, credentialOf, endpointOf, libreChatProviderName, rendersBuiltInAnthropic, providerOfRef, splitModelRef, EFFORT_LEVELS } from "../providers/model-providers.mjs";
import { VENDOR_PREFIX } from "../providers/own-vendors.mjs";
import { ALL_MODELS, normalizeWho, roleNameOf, whoKind } from "../providers/model-grants.mjs";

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
/** Whether `value` is an address the tenant file accepts for a person (the rule every `emailAddress` field applies). */
export const isTenantEmail = (value) => typeof value === "string" && z.string().email().safeParse(value.trim()).success;

const emailAddress = (message) => z.string().email({ error: message, abort: true }).transform((value) => value.trim().toLowerCase());

// A record whose keys are the members of `keys`, each optional. A key outside the list is refused at the key, naming the list, as it always was
// (`z.partialRecord(z.enum(keys), value)` reports it as an unrecognized key of the whole record instead).
const keyedRecord = (keys, value) => z.record(z.string().refine((key) => keys.includes(key), { error: (issue) => enumMessage(keys, issue.input) }), value);

// A string is the text in the tenant's default language; a map keyed by language tag adds
// the others. Which keys are allowed depends on `locale`, so the tenant-level refinement below
// checks them (`tenant-text.mjs`), and the helpers there read either form.
const translatable = () =>
  z.union([nonEmpty(), z.record(nonEmpty(), nonEmpty())], {
    error: () => "must be a non-empty string, or a map of language tag to non-empty string",
  });

// The fork's `MCP_SERVER_TITLE_PATTERN` (`packages/data-provider/src/mcp.ts`): the head refuses a title outside it.
const SERVER_TITLE = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}'\u2019 -]*$/u;

const hexColor = () => z.string().regex(/^#[0-9a-fA-F]{6}$/, "must be a 6-digit hex colour (\"#rrggbb\")");

// The glyphs `src/render/brand/avatar.mjs` knows how to draw by hand, other than the
// universal `initial` fallback. Adding a new hand-drawn glyph is a change in both places: a
// case in the renderer's switch and a name here, kept together on purpose so the schema can
// never accept a glyph name the renderer does not recognise.
export const KNOWN_GLYPHS = ["check"];


// The root voice's character. Every field has the product's neutral default (`personality.mjs`), so a tenant that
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
     *  the person reading it. Unset, it is `persona.description`. */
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
// a raw hex anywhere else in this file or in the generator (`src/render/brand/avatar.mjs`):
// see `docs/develop/decisions.md`, row of 2026-09-17. `fg`/`ring` are the identity's own ink
// (a client's real logo colour is fixed and identical in both themes; only the drawn glyphs
// change per theme), `bg` is the pale surface the square is filled with, chosen so `fg` on
// `bg` measures at least 4.5:1 (`src/render/brand-contrast.test.mjs`) — ours to pick, even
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
// theme (`deploy/overlay/patch-css.mjs`, spike in `docs/develop/overlay.md`). Optional and
// unrelated to `palette`: `palette` names per-voice avatar hues, this is the one hue applied
// to buttons, links and focus rings across the whole interface. A tenant that omits it (the
// primary stays neutral and the palette hues remain the only colour signal,
// the brand brief) ships the fork's own default teal untouched.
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
// vector art, a raster the generator embeds with `<image>`), the bare `initial` fallback
// for a voice with neither yet, or a `character` face (`characters.mjs`; its values are checked
// below, where the voice can be named). `logo` is a path relative to the tenant directory.
const VoiceAvatarSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("glyph"), glyph: z.enum(KNOWN_GLYPHS), hue: nonEmpty() }).strict(),
  z.object({ kind: z.literal("logo"), logo: nonEmpty(), hue: nonEmpty() }).strict(),
  z.object({ kind: z.literal("initial"), hue: nonEmpty() }).strict(),
  z.object({ kind: z.literal("character"), character: nonEmpty(), color: nonEmpty().optional(), accessory: nonEmpty().optional(), glasses: z.boolean().optional() }).strict(),
]);

const BrandSchema = z
  .object({
    // Named hues, resolved by `hue:` fields on `mark` and on `voices[].avatar`. Never a raw
    // hex outside this map.
    palette: z.record(nonEmpty(), PaletteEntrySchema),
    mark: BrandMarkSchema,
    // How the faces of every voice are drawn (`characters.mjs`), one style for the whole tenant.
    faceStyle: z.enum(FACE_STYLES).default(FACE_STYLES[0]),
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

// Company sign-in: one OpenID Connect provider per installation (the head runs one, `socialLogins.js`). `google` and `entra` have a fixed issuer
// (Google's, or the tenant's own from `tenantId`); `generic` is any provider whose issuer is an https address (Okta, Keycloak, Authentik).
// The names of the two client credentials are the same for every provider. `render-env.mjs` writes them to `secrets.env` as LibreChat's own
// `OPENID_CLIENT_ID`/`OPENID_CLIENT_SECRET`, and `OPENID_SESSION_SECRET` (the key the head signs its sign-in session with: without it the head does not
// configure OpenID at all) is a credential of its own the installer makes and render makes when it is missing. Exported so the call sites cannot drift apart.
export const OIDC_PROVIDERS = ["google", "entra", "generic"];
export const OIDC_CREDENTIAL_REFS = ["OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"];
export const OIDC_SESSION_SECRET_REF = "OPENID_SESSION_SECRET";
export const GOOGLE_ISSUER = "https://accounts.google.com";

const OidcAuthSchema = z
  .object({
    kind: z.literal("oidc"),
    provider: z.enum(OIDC_PROVIDERS),
    // `generic` only: the issuer the provider's discovery document is under (`<issuer>/.well-known/openid-configuration`).
    issuer: nonEmpty().optional(),
    // `entra` only: the directory (tenant) id, a GUID (Entra's discovery document names the GUID as the issuer, never a domain), which makes the issuer `https://login.microsoftonline.com/<tenantId>/v2.0`.
    tenantId: nonEmpty().optional(),
    // `entra` only: a group (its object id) a person must be a member of to sign in, on top of the domain and the roster.
    requiredGroup: z.string().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, "a group is named by its object id, a GUID").optional(),
    // The email domains whose accounts may sign in (`registration.allowedDomains`). At least one: an open provider would let anyone with an account at it in.
    allowedDomains: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, "an email domain is lower-case letters, digits, dots and hyphens (example.com)")).min(1),
    // The text of the sign-in button, in the tenant's default language. Unset: "Sign in with Google" (and the like) in that language.
    label: z.string().trim().min(1).max(60).regex(/^[^\r\n"#$\\`]+$/, "must not hold a line break, a double quote, #, $, a backslash or a backtick (the value goes into an env file)").optional(),
    // Who may join: `roster` (the default) lets an address sign in only when a role lists it (or it is the owner, or an administrator invited it);
    // `domain` lets every address of `allowedDomains` in, as a member. `docs/administer/sign-in.md`, "Who may join".
    joinPolicy: z.enum(["domain", "roster"]).default("roster"),
    // The claim the account's email is read from. Unset: the head's own order (`email`, then `preferred_username`, then `upn`).
    emailClaim: z.string().regex(/^[A-Za-z0-9_.:-]+$/, "must be a claim name").optional(),
  })
  .strict();

const AuthSchema = z.discriminatedUnion("kind", [z.object({ kind: z.literal("email-only"), passkeys: z.boolean().optional() }).strict(), OidcAuthSchema]);

/** The issuer a head asks for the provider's discovery document: Google's, the directory's, or the one given. */
export function oidcIssuer(auth) {
  if (auth.provider === "google") return GOOGLE_ISSUER;
  if (auth.provider === "entra") return `https://login.microsoftonline.com/${auth.tenantId}/v2.0`;
  return auth.issuer;
}

const ModelRoutingSchema = z
  .object({
    // Model references (`<provider id>/<model id>`), each checked against the providers' lists. The person-driven ones only: the models of
    // the other jobs are `models.services`. Both are optional: what a job runs on when the file names no model is `providers/model-jobs.mjs`'s.
    chat: nonEmpty().optional(),
    memoryAgent: nonEmpty().optional(),
    // What a voice's browser helper, reading helper and desktop helper run on (`helpers.mjs`).
    browserAgent: nonEmpty().optional(),
    readingAgent: nonEmpty().optional(),
    desktopAgent: nonEmpty().optional(),
    // What a scheduled chat runs on when its schedule names no model. Unset, its voice's.
    schedules: nonEmpty().optional(),
  })
  .strict();

const ModelDefaultsSchema = z
  .object({
    // Both are written explicitly because leaving either empty produces a window nobody
    // chose: LibreChat resolves an unset context as `(catalog_context - catalog_max_output)
    // * 0.95`, which spends a chunk of the window reserving room for an output length no
    // reply may ever use. Sync/render writes both into every voice's `model_parameters` and
    // into the picker's own preset, so the client shows the same ceiling the server budgets
    // with. Once flagged as unhomed; this is that home.
    maxContextTokens: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
  })
  .strict();

// The rendered `librechat.yaml`'s `titleConvo`/`titleModel`/`titlePrompt` on each endpoint.
// `language: "conversation"` (the default) asks the title model to write in
// whatever language the conversation itself is in; `language: "locale"` overrides that and
// asks for this tenant's own `locale` instead, for a tenant whose own UI language and its
// users' conversations do not agree (a picker in Italian where a conversation started in
// English should not have to fight the title language stays on the `conversation` default).
const ModelTitlesSchema = z
  .object({
    language: z.enum(["conversation", "locale"]).default("conversation"),
  })
  .strict();

// Bedrock's own Converse API guardrail, applied on every call
// (`GuardrailConfiguration`, the fork's `packages/api/src/types/bedrock.ts`). `trace` is the
// tenant's own on/off switch for whether the guardrail's assessment trace is logged (see
// `docs/self-host/tenants.md`'s runbook line: a PII-masking guardrail keeps this on so the
// masking stays provable); the fork also has an `enabled_full` trace level this schema never
// exposes, since nothing here needs the extra debug detail on top of a plain audit trail.
const BedrockGuardrailSchema = z
  .object({
    id: nonEmpty(),
    version: nonEmpty(),
    trace: z.boolean(),
  })
  .strict();

// A price per million tokens, an override of the fork's own table for a model the table does not know or
// a contract that differs from the list price. A subscription's rows are priced the same way ("would have cost").
const ModelPriceSchema = z
  .object({
    input: z.number().nonnegative(),
    output: z.number().nonnegative(),
    cacheRead: z.number().nonnegative().optional(),
    cacheWrite: z.number().nonnegative().optional(),
  })
  .strict();

// One grant of an API key (`providers[].grants`).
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

// One provider LibreChat speaks to. What each kind needs (credential, baseURL, region) is `KIND_SPEC`'s; a field a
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
    // the residency of the profile itself, which `models.residency: eu` then enforces); vertex picks the Google Cloud location.
    region: nonEmpty().optional(),
    // Bedrock only: the Converse API guardrail applied on every call.
    guardrail: BedrockGuardrailSchema.optional(),
    // Bedrock only: an application inference profile ARN makes this tenant's Bedrock spend its own line in AWS Cost
    // Explorer; `buildBedrockExtras` maps every model id of this provider to this one ARN.
    inferenceProfileArn: nonEmpty().optional(),
    models: z.array(ProviderModelSchema).min(1),
    // `openai-compatible` only: the operator's written statement of where this endpoint runs and on what terms. Under `models.residency: eu`
    // it is what lets such an endpoint load, since the file cannot show where it is (`residency.mjs`); the doctor lists it.
    residencyAttestation: nonEmpty().optional(),
    // The model this provider makes pictures with (`voices[].pictures`, `picture-routes.mjs`). Optional where the kind has a default (a ChatGPT plan, an
    // OpenAI key, Vertex, a Gemini key); an `openai-compatible` endpoint (an Azure deployment) makes pictures only when it names one.
    pictureModel: nonEmpty().optional(),
    // Who may use this key and with which models: `[{ who, models }]` (`model-grants.mjs`). `who` is an email, `role:<name>` or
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
    if (provider.pictureModel !== undefined && !takesPictureModel(provider)) bad(["pictureModel"], `${label} takes no pictureModel (a ChatGPT plan, openai, openai-compatible, vertex and google providers make pictures)`);
    if (provider.residencyAttestation !== undefined && !ATTESTABLE_KINDS.includes(provider.kind)) bad(["residencyAttestation"], `${label} does not take a residencyAttestation (only ${ATTESTABLE_KINDS.join(", ")}: the other kinds' residency is read from their region and model ids)`);
    if (spec.credential === null && !spec.needsCredential && !spec.optionalCredential && provider.credential) bad(["credential"], `${label} takes no credential`);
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
    if (provider.id.startsWith(VENDOR_PREFIX)) bad(["id"], `${label} has an id that starts with "${VENDOR_PREFIX}", which is the product's own list of vendors for people outside the installation`);
    // guardrail/inferenceProfileArn are AWS Bedrock's own Converse API and Cost Explorer mechanisms.
    for (const field of ["guardrail", "inferenceProfileArn"]) {
      if (provider[field] && provider.kind !== "bedrock") bad([field], `${label} does not take ${field} (a bedrock-only option)`);
    }
    const seen = new Set();
    for (const [index, model] of provider.models.entries()) {
      if (seen.has(model.id)) bad(["models", index, "id"], `${label} lists model "${model.id}" twice`);
      seen.add(model.id);
    }
  });

// The models of the jobs that have one of their own (`SERVICE_IDS`): each is a model reference (`<provider id>/<model id>`), checked against the
// providers' lists. One with no model runs on Vera's default (`providers/model-jobs.mjs`), which the loader writes in. The accounts that pay for a
// job whose model is on a `subscription` provider are given to it in Settings (`service:<id>` among an account's holders); a job on an API-key
// provider pays with that provider's key; titles, quick prompts and summaries are made for one person, whose own plan pays for them.
const ModelServiceSchema = z.object({ model: nonEmpty().optional() }).strict();
// The research service also bounds a `web_research` run (`src/services/websearch/research.mjs`, defaults `DEFAULT_LIMITS`): the rounds of search and reading, the pages it may open,
// the tokens every model call of the run may use together, and the seconds it may take (the `websearch` server entry's `timeout`, in milliseconds, must stay above it).
const ResearchServiceSchema = z
  .object({
    model: nonEmpty().optional(),
    limits: z.object({ rounds: z.number().int().min(1).max(8), pages: z.number().int().min(1).max(40), tokens: z.number().int().min(10_000).max(2_000_000), seconds: z.number().int().min(30).max(3_600) }).partial().strict().optional(),
  })
  .strict();
const ModelServicesSchema = z
  .object({
    skills: ModelServiceSchema.optional(),
    research: ResearchServiceSchema.optional(),
    titles: ModelServiceSchema.optional(),
    // Unset, the title model the file chooses, else the default.
    quickPrompts: ModelServiceSchema.optional(),
    // Unset, a conversation is summarised by the model it runs on.
    summaries: ModelServiceSchema.optional(),
    // The text that leaves in a person's name (docs/develop/head/approvals.md, "Text in your name").
    writing: ModelServiceSchema.optional(),
    // Re-reads a payment or a deletion before its card (docs/develop/write-approval-gate.md).
    secondRead: ModelServiceSchema.optional(),
    // Prepares the sheet of an agent of a person's own from one sentence (docs/develop/head/new-chat.md, "From one sentence").
    agentDraft: ModelServiceSchema.optional(),
    // Vera's own rounds (`features.initiative`): the model they run on, the same for everyone who may use it. Unset, the middle one each person has.
    initiative: ModelServiceSchema.optional(),
  })
  .strict();

const ModelsSchema = z
  .object({
    // `eu`: every provider must keep the prompts in the EU (`residency.mjs`), and the load refuses the ones that cannot, services included.
    residency: z.enum(RESIDENCY_VALUES).optional(),
    providers: z.array(ProviderSchema).min(1),
    routing: ModelRoutingSchema.prefault({}),
    // The effort of the jobs that are no voice, by job id; a voice's is `voices[].effort`.
    efforts: z.object({ browser: z.enum(EFFORT_LEVELS).optional(), reading: z.enum(EFFORT_LEVELS).optional(), desktop: z.enum(EFFORT_LEVELS).optional(), schedules: z.enum(EFFORT_LEVELS).optional() }).strict().optional(),
    defaults: ModelDefaultsSchema,
    titles: ModelTitlesSchema.prefault({}),
    services: ModelServicesSchema.prefault({}),
  })
  .strict()
  .superRefine((models, ctx) => {
    const bad = (path, message) => ctx.addIssue({ code: "custom", path, message });
    const ids = new Set();
    // A residency tenant refuses a provider that can leave the EU. Every service model (research, memory, skills, titles, ...)
    // is a model of some provider, so refusing the provider refuses the service on it; web research has no EU provider, so it stays unavailable.
    if (models.residency === "eu") {
      for (const [index, provider] of models.providers.entries()) for (const issue of residencyIssues(provider)) bad(["providers", index, ...issue.path], issue.message);
    }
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
      // Vera's own app at this provider, held by the connect service (the tenant's `connect.url`): the client is its, so this takes `scope` and nothing else.
      connect: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "a provider's name is letters, digits and . _ -").optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("oauth-user"),
      // A per-user OAuth server THIS deployment runs itself, and the only thing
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
      // lands in the head's `secrets.env` - a shared name would hand one service the other's
      // client with neither side failing. Hence the `GOOGLE_MCP_*` prefix; `render-env.mjs`'s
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

// The write-approval gate, scoped per server. Mirrors `endpoints.agents.toolApproval`
// in `librechat.yaml`: `deny` blocks a matching tool outright even under `mode: bypass`, `ask`
// suspends it to the checkpointer for an in-chat approve/reject click. Patterns are bare tool
// names or `tool_search`-style globs (`save_*`), WITHOUT the `_mcp_<server>` suffix: the
// renderer appends that suffix itself, once, so a rename of the server does not need
// every pattern rewritten by hand.
const ApprovalSchema = z
  .object({
    ask: z.array(nonEmpty()).default([]),
    deny: z.array(nonEmpty()).default([]),
  })
  .strict();

// The client a voice works for (`voices[].client`) is a slug, and the memory gate writes it as the tag `client:<slug>` on every memory that voice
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

// A server the install itself runs (`hosted-servers.mjs`, docs/develop/servers/gws.md, openwa.md, telegram.md). Names of files under the credential root, never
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
      // This person's session in the one OpenWA container (its name there), and the name the person's operator key is made under. Stable: renaming the server does not move the session.
      account: z.string().regex(ACCOUNT_ID, "an account is a lowercase name of letters, digits and hyphens, starting with a letter (32 at most)"),
      adminKeyFile: credentialFile.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("telegram"),
      // This person's directory of the Telegram volume (their session, aliases and transcripts), stable under a rename of the server.
      account: z.string().regex(ACCOUNT_ID, "an account is a lowercase name of letters, digits and hyphens, starting with a letter (32 at most)"),
      apiIdFile: credentialFile,
      apiHashFile: credentialFile,
      // Optional: a second bearer the gate lets through, for the tools of the same machine that already speak to Telegram directly (the owner's coding agents), each rotated alone.
      userTokenFile: credentialFile.optional(),
      expectedUsername: z.string().regex(/^[A-Za-z0-9_]{4,32}$/, "a Telegram username without the @").optional(),
    })
    .strict(),
]);

/**
 * What only the whole server list can say about the servers the install hosts. WhatsApp and Telegram are each person's own: a server of either kind names its owner, a person has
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

/** The name of a tool argument: what an MCP tool's JSON schema calls a property. */
const ARGUMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** The most `readCalls` rules, and the most `askCalls` rules, one server declares, and the longest regular expression or value a condition holds. */
export const MAX_READ_CALL_RULES = 32;
const MAX_READ_CALL_TEXT = 512;

/**
 * Why a `pattern` of a read condition is not one the head honours, or null when it is. It starts with `^` and ends with an unescaped `$`,
 * compiles, and stays in the subset that cannot backtrack without end: no backreference, only `(...)` and `(?:...)` groups, no group followed
 * by `+`, `*` or `{`, and no group that holds an alternation or another group followed by `?`. The head wraps the body whole, so `^a|b$`
 * cannot leave one side open, and matches with a linear-time engine. Kept in step with `readCallPatternProblem` in the fork's
 * `packages/api/src/agents/hitl/readCalls.ts`.
 */
function anchoredPatternProblem(pattern) {
  if (pattern.length < 2 || !pattern.startsWith("^") || !pattern.endsWith("$")) return "must be anchored: start with ^ and end with $";
  const body = pattern.slice(1, -1);
  if ((body.length - body.replace(/\\+$/, "").length) % 2 === 1) return "must end with an unescaped $";
  try {
    new RegExp(`^(?:${body})$`);
  } catch (err) {
    return `does not compile (${err.message})`;
  }
  const open = [];
  for (let index = 0; index < body.length; index++) {
    const char = body[index];
    if (char === "\\") {
      if (/[0-9k]/.test(body[index + 1] ?? "")) return "has a backreference";
      index++;
    } else if (char === "[") {
      const first = body[index + 1] === "^" ? index + 2 : index + 1;
      if (body[first] === "]") return "has an empty character class";
      for (index = first; index < body.length && body[index] !== "]"; index++) if (body[index] === "\\") index++;
    } else if (char === "(") {
      if (body[index + 1] === "?" && body.slice(index, index + 3) !== "(?:") return "has a group that is not a plain or (?: group";
      open.push({ hasAlternation: false, hasGroup: false });
    } else if (char === "|") {
      for (const group of open) group.hasAlternation = true;
    } else if (char === ")") {
      const group = open.pop();
      const next = body[index + 1];
      if (next === "+" || next === "*" || next === "{") return "has a quantified group, which can backtrack without end";
      if (next === "?" && (group.hasAlternation || group.hasGroup)) return "has an optional group that holds an alternation or another group";
      if (open.length > 0) open[open.length - 1].hasGroup = true;
    }
  }
  return null;
}

// One condition on an argument of a call: that argument is a string that is one of `oneOf` (capitals and the spaces around it ignored: a method is a method in any case), or that `pattern` matches whole.
// `decode: true` (with `pattern`, for a URL argument) matches the value as a URL parser reads it: tabs and line breaks removed, edges trimmed, percent-escapes decoded once; a value that does not decode is unreadable.
const ReadCallConditionSchema = z
  .object({
    argument: nonEmpty().refine((name) => ARGUMENT_NAME.test(name), "an argument name is a plain identifier"),
    oneOf: z.array(z.string().max(MAX_READ_CALL_TEXT)).min(1).max(32).optional(),
    pattern: z.string().min(1).max(MAX_READ_CALL_TEXT).optional(),
    decode: z.boolean().optional(),
  })
  .strict()
  .superRefine((condition, ctx) => {
    if (condition.decode !== undefined && condition.pattern === undefined) {
      ctx.addIssue({ code: "custom", path: ["decode"], message: `the condition on "${condition.argument}" sets decode without a pattern: decode applies to a pattern` });
    }
    if ((condition.oneOf === undefined) === (condition.pattern === undefined)) {
      ctx.addIssue({ code: "custom", message: `the condition on "${condition.argument}" sets exactly one of oneOf and pattern` });
    }
    const problem = condition.pattern === undefined ? null : anchoredPatternProblem(condition.pattern);
    if (problem) ctx.addIssue({ code: "custom", path: ["pattern"], message: `the pattern of "${condition.argument}" ${problem}` });
  });

// A call of one tool that the rule names: every condition of `when` holds. In `readCalls` the call is a read and anything else of that tool asks; in `askCalls` the call asks and anything else of that tool runs free.
const CallRuleSchema = z
  .object({
    // The server's tool name as the server advertises it, without the head's `_mcp_<server>` suffix. No globs: the call is told apart by its arguments, so the tool is exact.
    tool: nonEmpty().refine((tool) => /^[A-Za-z0-9_.-]{1,128}$/.test(tool), "a tool name has letters, digits, `_`, `.` and `-` only"),
    when: z.array(ReadCallConditionSchema).min(1).max(8),
  })
  .strict();

/**
 * One argument of one tool of a server that the head fills with a file of the calling voice's workspace folder
 * (`docs/develop/servers/workspace.md`, "Handing a file to another tool"). The model writes `{ "workspace_path": "<path>" }` where the tool
 * expects the bytes; right before the call leaves, the head replaces it with them in the shape the argument takes, so a file reaches
 * the tool without passing through the model.
 */
const FileRefSchema = z
  .object({
    // The server's tool name as the server advertises it, without the head's `_mcp_<server>` suffix. No globs: each pair is an
    // argument the tenant has read in the tool's schema.
    tool: nonEmpty().refine((tool) => /^[A-Za-z0-9_.-]{1,128}$/.test(tool), "a tool name has letters, digits, `_`, `.` and `-` only"),
    // The argument that takes the file, a top-level property of the tool's input.
    argument: nonEmpty().refine((name) => ARGUMENT_NAME.test(name), "an argument name is a plain identifier"),
    // How the argument wants the bytes. `base64`: a string of the file's bytes in standard base64.
    shape: z.enum(["base64"]).default("base64"),
    // Another argument of the same tool that takes the lowercase hex SHA-256 of the bytes (workspace-mcp's `base64_sha256`). The head sets it
    // from the bytes it read, replacing a value the model wrote, so the server can check what arrived.
    sha256: nonEmpty().refine((name) => ARGUMENT_NAME.test(name), "an argument name is a plain identifier").optional(),
    // Another argument of the same tool that takes the file's media type (workspace-mcp's `content_mime_type`). The head sets it from the file's
    // extension when the model wrote none; a value the model wrote stays.
    mimeType: nonEmpty().refine((name) => ARGUMENT_NAME.test(name), "an argument name is a plain identifier").optional(),
  })
  .strict()
  .superRefine((ref, ctx) => {
    const names = [ref.argument, ref.sha256, ref.mimeType].filter((name) => name !== undefined);
    if (new Set(names).size !== names.length) {
      ctx.addIssue({ code: "custom", message: `fileRefs for "${ref.tool}": the argument, sha256 and mimeType must be three different arguments` });
    }
  });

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
    // against. Free text, not an enum: it names a Google account, a Linear
    // workspace, a Chrome profile, or a memory bank, and those namespaces do not overlap.
    identity: nonEmpty(),
    // whose this server is. An email: the server (a browser profile, a mailbox, an account) is that user's
    // alone, and nobody else's role reaches it. Unset: it is shared, and the roles whose `connectors` list it reach it.
    // Every browser mount must name its owner.
    owner: emailAddress("a server owner must be an email address").optional(),
    // Which connected machines receive the connector: `all` of each person who reaches it, `none`, or the ones listed as
    // `<email>/<machine id>`. Absent is `all`, except for the web search (`machine-connectors.mjs`).
    machines: z.union([z.enum(["all", "none"]), z.array(z.string().regex(/^[^/\s]+@[^/\s]+\/[a-z0-9][a-z0-9-]{0,39}$/, "a machine is named <email>/<machine id>"))]).optional(),
    // The most this connector may be opened to outside Vera (`outside.mjs`). Only on a connector of the installation; absent is "as today".
    outside: z.enum(LEVELS).optional(),
    // `install` (the default) is one account for everyone; `user` gives each user their own, which only the
    // memory server supports: its `identity` is then the owner's bank and every other user's is `<identity>-<user id>`
    // (`memory-bank.mjs`).
    scope: z.enum(["install", "user"]).default("install"),
    // Which memory this server is, by field and never by name. `personal` mounts the signed-in person's one
    // private archive (`scope: user`, one bank in the URL); `group` mounts the installation's shared archive (`scope:
    // install`, a fixed bank, every write through an approval card). Unset: not a memory server.
    memory: z.enum(["personal", "group"]).optional(),
    // The healthcheck hook. Optional: most servers have none yet.
    healthcheck: HealthcheckSchema.optional(),
    // `deny`/`ask` tool-approval patterns for this server; see `ApprovalSchema` above. Most
    // servers have neither, so this defaults to empty rather than being required everywhere.
    approval: ApprovalSchema.default({ ask: [], deny: [] }),
    // This server's mutating tools, declared once per server (the rule: a
    // write must not happen without an explicit click) and merged by `render-librechat.mjs`
    // into the same endpoint-level `toolApproval.ask` list the gate already uses,
    // with a one-line `reason` the in-chat card shows. Same pattern convention as `approval`
    // above: bare tool names or globs (`save_*`), WITHOUT the `_mcp_<server>` suffix the
    // renderer appends. LibreChat evaluates that list outside the model (SDK `decide()`:
    // deny -> ask -> allow -> bypass, `ask` checked before `bypass`, the fork's
    // node_modules/@librechat/agents/dist/esm/hooks/createToolPolicyHook.mjs:36-43), so a
    // matching call pauses for an approve/reject/edit click no model judgement can wave
    // through. Defaults to empty: a server whose writes are already gated by name in
    // `approval.ask` (the owner's own box) declares nothing here.
    writeTools: z.array(nonEmpty()).default([]),
    // The server's own mark, an SVG file of the tenant directory (`brand/logos/<x>.svg`, relative, never leaving the directory, like a voice's
    // avatar logo). It wins over every mark the product would recognise, and the head serves it through the same logo routes.
    logo: nonEmpty().refine((path) => /\.svg$/i.test(path) && !path.startsWith("/") && !path.includes("\\") && !path.split("/").includes(".."), "a server's logo is a relative path to an .svg file inside the tenant directory").optional(),
    // The inverse of `writeTools`, for a server whose tool list grows without this
    // file changing. `true` makes every tool of the server that `readTools` does not name
    // raise the same approval card a `writeTools` match does, so a tool nobody classified is a
    // write until somebody says otherwise. The renderer cannot ask the server which tools it
    // has, and the SDK ranks `ask` above `allow`, so the only offline encoding is to allow
    // what is known to be safe and let the endpoint fall through to `ask` for the rest
    // (`render-librechat.mjs`'s `buildToolApproval` has the whole account). MCP's
    // `readOnlyHint` annotation cannot count here: it is only visible over the wire, so
    // `veractl doctor` is what tells you to add such a tool to `readTools`.
    gateUnclassified: z.boolean().default(false),
    // tools of this server known not to write (bare names or globs, no
    // `_mcp_<server>` suffix, same convention as `writeTools`). Only meaningful with
    // `gateUnclassified: true`; the schema refuses it otherwise rather than let it sit unread.
    readTools: z.array(nonEmpty()).default([]),
    // For a server whose one generic tool reads or writes by its arguments (an HTTP method and a URL): the calls of that tool that are reads, told apart
    // by what the call says. A call of the tool that matches none of its rules asks, and so does one whose arguments cannot be read. Needs
    // `gateUnclassified: true`, and the tool must be named in no other list (`readTools`, `writeTools`, `approval`); `docs/develop/write-approval-gate.md`.
    readCalls: z.array(CallRuleSchema).max(MAX_READ_CALL_RULES).default([]),
    // The inverse of `readCalls`, for a server that is open by default: the calls of one generic tool that ask (an HTTP method and a URL, or code), every other call
    // of that tool running without a card. Same rule shape and matcher. Does not need `gateUnclassified`; a tool is in `readCalls` or in `askCalls`, never both, and
    // is named in no other list; `docs/develop/write-approval-gate.md`, "Asking only for the calls that cannot be taken back".
    askCalls: z.array(CallRuleSchema).max(MAX_READ_CALL_RULES).default([]),
    // Mirrors `mcpServers.<name>.serverInstructions` in `librechat.yaml`. `true` uses the
    // server's own advertised instructions, a string overrides them verbatim, and omitting
    // this (the default) sends none: most servers do not carry usage instructions worth the
    // context tokens.
    serverInstructions: z.union([z.boolean(), nonEmpty()]).optional(),
    // A short, plain-language caveat about what this server can and cannot do,
    // rendered as LibreChat's own `mcpServers.<name>.description` (the fork's
    // `packages/data-provider/src/mcp.ts:175` carries the field, its
    // `packages/api/src/mcp/utils.ts:613` allowlist passes it through to the client, and
    // `client/src/components/MCP/MCPServerMenuItem.tsx:87-88` shows it to the user). Where
    // it matters, it matters exactly once: Brevo's official MCP authenticates with one
    // shared API key, so every action it takes is the same account's and no per-user
    // isolation is possible (see `docs/develop/servers/`).
    limit: nonEmpty().optional(),
    // The name the head shows for this server where it shows one (a browser mount's card header
    // says "Chrome Studio", not "browser-studio"): rendered as `mcpServers.<name>.title`, in the
    // tenant's default language like every other single-valued text (`welcome`, `footer`). The
    // head accepts only letters, digits, spaces, hyphens and apostrophes in it (the fork's
    // `MCP_SERVER_TITLE_PATTERN`), which the tenant check below enforces for every language.
    title: translatable().optional(),
    // path prefixes under this server's own origin whose links in a tool result are files
    // (`["/attachments/"]` for the Google Workspace server, which saves a download and answers with a
    // link only it can open). The head fetches such a link from the server's transport origin and
    // under these prefixes only, stores it as a file of the conversation owned by whoever asked, reads
    // it back to the model and removes the link from what model and owner see (`docs/develop/head/tool-files.md`,
    // "A file a tool hands back by link"). Unset or empty: a link in a result stays as written.
    // Each prefix starts and ends with `/` and carries no query, fragment, backslash, `%` or `..`;
    // a stdio server has no origin to lock to, so it cannot declare any (checked below).
    fileLinks: z.array(nonEmpty()).default([]),
    // The public origin (`https://<host>[:port]`, nothing after it) the links of this server carry when it is not the transport's: the compose `gws` service
    // writes `https://<tenant domain>/attachments/<id>` into the links it answers with (`WORKSPACE_EXTERNAL_URL`) while the head reaches it on loopback. A link on this
    // origin under a `fileLinks` prefix is taken for the server's own, and is still fetched from the transport's origin, never from this one, with the same
    // checks as any other link (`docs/develop/head/tool-files.md`). It only names what to recognise; no request goes to it. Needs `fileLinks`.
    fileLinkOrigin: z.string().optional(),
    // The tools of this server whose results carry its file links, by the name the server advertises (`get_drive_file_download_url`). Declared, a link counts
    // only in the result of one of them: the same address inside a document, a mail or a search hit is shown as written and never fetched, so text somebody else
    // wrote cannot make the head store a file as the person who reads it. Required beside `fileLinkOrigin`; on a server with none, unset means every tool's result.
    fileLinkTools: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)).default([]),
    // The hosts whose pictures the head fetches by itself for a card that binds one to a result of this server (`docs/self-host/tenants.md`): exact hosts or
    // `*.suffix`. Any other picture is fetched only when the person presses for it. Never the workspace's or the web search's: what they return is
    // whatever a run or a page wrote.
    imageHosts: z
      .array(z.string().regex(/^(\*\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, "is not a host (example.com) or a suffix (*.example.com)"))
      .default([]),
    // Arguments of this server's tools that take a file of the calling voice's workspace folder (`FileRefSchema`): the model writes
    // `{ "workspace_path": "<path>" }` there and the head swaps in the bytes right before the call leaves, read as the person from that
    // voice's folder only, up to 25 MiB (`docs/develop/servers/workspace.md`). Needs `features.workspace`. A model never holds the bytes: the
    // stored message, the approval card and the receipt carry the path.
    fileRefs: z.array(FileRefSchema).default([]),
    // This server is run by a container of the install, not by something of the box underneath. Absent: the entry names an address the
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
    if (server.readCalls.length > 0 && !server.gateUnclassified) {
      ctx.addIssue({ code: "custom", path: ["readCalls"], message: `server "${server.name}" lists readCalls but does not set gateUnclassified: true, so nothing would ask for the calls they do not list` });
    }
    for (const list of ["readCalls", "askCalls"]) {
      const rules = server[list];
      if (rules.length === 0) continue;
      if (server.memory !== undefined) {
        ctx.addIssue({ code: "custom", path: [list], message: `memory server "${server.name}" cannot list ${list}: a memory tool is read or written by its name` });
      }
      const claimed = [...server.readTools, ...server.writeTools, ...server.approval.ask, ...server.approval.deny];
      const other = list === "readCalls" ? server.askCalls : server.readCalls;
      for (const rule of rules) {
        if (claimed.some((pattern) => toolPatternToRegex(pattern).test(rule.tool))) {
          ctx.addIssue({ code: "custom", path: [list], message: `server "${server.name}" lists ${list} for "${rule.tool}", which readTools, writeTools or approval already classify by name: leave the tool out of them` });
        }
        if (list === "askCalls" && other.some((read) => read.tool === rule.tool)) {
          ctx.addIssue({ code: "custom", path: [list], message: `server "${server.name}" lists "${rule.tool}" in both readCalls and askCalls: a tool either asks except for its reads or runs free except for its asks` });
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
    if (server.fileLinkOrigin !== undefined) {
      let origin = null;
      try {
        const parsed = new URL(server.fileLinkOrigin);
        if ((parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.origin === server.fileLinkOrigin) origin = parsed.origin;
      } catch {
        // not a URL: refused below
      }
      if (origin === null) {
        ctx.addIssue({
          code: "custom",
          path: ["fileLinkOrigin"],
          message: `server "${server.name}" has a fileLinkOrigin "${server.fileLinkOrigin}" that is not an origin: write https://<host>[:port], in lowercase, with no path, credentials, query or trailing "/"`,
        });
      }
      if (server.fileLinks.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["fileLinkOrigin"],
          message: `server "${server.name}" declares fileLinkOrigin without fileLinks: the origin only says where the links of the declared prefixes are written`,
        });
      }
      if (server.fileLinkTools.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["fileLinkOrigin"],
          message: `server "${server.name}" declares fileLinkOrigin without fileLinkTools: a public address is a link only in the result of the tools that issue links, never in any text`,
        });
      }
    }
    if (server.fileLinkTools.length > 0 && server.fileLinks.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["fileLinkTools"],
        message: `server "${server.name}" declares fileLinkTools without fileLinks: the tools only say where the links of the declared prefixes are issued`,
      });
    }
    const refPairs = new Set();
    for (const ref of server.fileRefs) {
      const pair = `${ref.tool}\0${ref.argument}`;
      if (refPairs.has(pair)) {
        ctx.addIssue({ code: "custom", path: ["fileRefs"], message: `server "${server.name}" declares fileRefs for "${ref.tool}" argument "${ref.argument}" twice` });
      }
      refPairs.add(pair);
    }
    if (server.imageHosts.length > 0 && (server.name === "workspace" || server.name === "websearch")) {
      ctx.addIssue({
        code: "custom",
        path: ["imageHosts"],
        message: `server "${server.name}" cannot declare imageHosts: what it returns is whatever a run or a web page wrote, so no address in it is fetched without a press`,
      });
    }
    if (server.fileLinks.length > 0 && server.transport.kind !== "streamable-http") {
      ctx.addIssue({
        code: "custom",
        path: ["fileLinks"],
        message: `server "${server.name}" declares fileLinks but its transport is ${server.transport.kind}: only a streamable-http server has an origin the links can be locked to`,
      });
    }
    // A package a stdio server runs from a registry is pinned, so the head's image carries it and no start downloads it.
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
      if (kind === "google-workspace" && server.auth.kind !== "none") issue(["auth"], `server "${server.name}" is a hosted Google account: it answers on loopback and is pinned to one account, so its auth is \`none\` (a per-user authorization server is \`auth.kind: oauth-user\`, docs/develop/servers/gws.md)`);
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
    // this true; the render/sync step does not enforce that today, so a
    // tenant with two is a data mistake to catch by reading the picker, not a schema error.
    softDefault: z.boolean().default(false),
    // Relative path (from this tenant's own directory) to the voice's own prompt file, e.g.
    // `prompts/voice/chat.md`. `render-prompt.mjs` appends it last, after this tenant's
    // `prompts/surfaces.md` and `prompts/memory.md` and the opening rules block (the corpus's
    // own for a coding-harness tenant): a voice describes how to talk, never
    // what is allowed.
    prompt: nonEmpty(),
    // How the voice's avatar is drawn: a glyph the generator knows, the voice's own logo file,
    // or the bare initial. Colours come from `brand.palette` by hue name.
    avatar: VoiceAvatarSchema,
    // Unset, Vera's default: the strongest model for a voice talked to, a faster one for a voice another hands work to (`providers/model-jobs.mjs`).
    model: nonEmpty().optional(),
    // How long the model thinks for this voice (`providers/model-providers.mjs`, `effortParameters`). Unset is `normal`, the model's own default.
    effort: z.enum(EFFORT_LEVELS).optional(),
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
    describeIntent: z.union([z.boolean(), z.literal("deferred")]).default(false),
    // The voice may stop to ask the person a question (`ask_user_question`) and put a surface of cards, choices and buttons in the chat (`present`). Both tools
    // pause the run on the same interrupt, so they come together; the voice's agent gets `ask_user_question` in its tools and the head equips the card
    // tool beside it. On unless a voice turns it off (`asks: false`): the head takes the two from a subagent and from a caller that cannot resume a run.
    // Where they do not fit under `ceiling`, the sync leaves them out and says so.
    asks: z.boolean().default(true),
    // The voice can make pictures (`generate_picture`, the head's own tool), on the installation's providers in the order of `picture-routes.mjs`. Off unless
    // turned on: the description the voice writes goes to the provider that makes the picture. Refused where no provider can make one.
    pictures: z.boolean().default(false),
    // The client this voice works for, as a slug (`acme`). The memory gate adds the tag `client:<slug>` to every memory the voice writes, from this
    // field and never from anything the model sends, and the voice counts as a client voice (it is not given a person's own connectors unless the owner
    // picks them). The memory server is the one `memory: personal` server every voice mounts.
    client: z.string().regex(CLIENT_SLUG, "a client is a lowercase slug (letters, digits, dots, hyphens, underscores), like `acme`").optional(),
    // whose this voice is. An email: the voice is that person's alone (nobody else sees it in the picker, in Settings or in a run, an
    // administrator included) and it mounts only servers owned by the same person or the installation's own services. Unset: shared.
    owner: emailAddress("an agent owner must be an email address").optional(),
    // Only a voice that can spawn children sets this (today: `chat` alone).
    subagents: SubagentsSchema.optional(),
    // Whether an outside tool may ask this voice (`outside.mjs`). Absent is closed.
    outside: z.enum(VOICE_LEVELS).optional(),
  })
  .strict();

// The browser panel's own settings (`features.browserPanel`, docs/develop/servers/browser.md "The browser panel"). Every field has a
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
    escalation: z.boolean(),
    browser: z.boolean(),
    // A voice with a browser hands a long browser task to a helper on a model of its own, and a voice whose servers classify their reads hands
    // long reading to one with those read tools only (`helpers.mjs`). Default on.
    browserHelper: z.boolean().default(true),
    readingHelper: z.boolean().default(true),
    memory: z.boolean(),
    inboxPush: z.boolean(),
    budgetGuard: z.boolean(),
    meilisearch: z.boolean(),
    // The self-learning skills loop (`skills` service): a git repo of skills
    // the head hot-reloads, a service that reflects after conversations, and the owner's skills
    // tools. Defaults to false; it needs the `skills` block and the `SKILLS_API_KEY` credential.
    skills: z.boolean().default(false),
    // `routine-notify` service, the poller that tells the owner what his
    // scheduled chats did (`src/services/routine-notify`). Default false. It posts through the inbox
    // route as one user per pass: it runs once per inbox sender.
    routineNotify: z.boolean().default(false),
    // `watch` service, the URL and price watcher (`src/services/watch`).
    // Default false. Needs a `watch` server entry (the loopback URL the service binds), the
    // `WATCH_API_KEY` credential (its bearer) and one inbox user (its alerts are posted as him).
    watch: z.boolean().default(false),
    // `pages` service, the saved drafts and documents with version-checked
    // writes (`src/services/pages`). Default false. Needs a `pages` server entry (the loopback
    // URL the service binds) and the `PAGES_API_KEY` credential (its bearer). No inbox user.
    pages: z.boolean().default(false),
    // `projects` service, the pages of each project as versioned files (`src/services/projects`, docs/develop/servers/projects.md).
    // Default false. Needs a `projects` server entry (the loopback URL the service binds), the `PROJECTS_API_KEY` credential
    // (its bearer) and the database password, since a project's record is the head's.
    projects: z.boolean().default(false),
    // `planning` service, plans that last for days and go on by themselves when answered (`src/services/planning`,
    // docs/develop/servers/planning.md). Default false, and on where `code` and `escalation` are and it says nothing (`impliedPlanning`,
    // which adds what it needs). Needs a `planning` server entry (the loopback URL the service binds), the
    // `PLANNING_API_KEY` credential (its bearer), the database password and `escalation`, which carries the questions.
    planning: z.boolean().default(false),
    // `workspace` service, a file area per person with a folder per voice (`src/services/workspace`,
    // docs/develop/servers/workspace.md). Default false. Needs a `workspace` server entry (the loopback URL the
    // service binds) and the `WORKSPACE_API_KEY` credential (its bearer). Its files live under the install's data directory.
    workspace: z.boolean().default(false),
    // EXPERIMENTAL: the workspace service may open a throwaway LibreOffice desktop for one person, voice and tenant, with no network
    // (docs/develop/servers/desktop-container.md). Default false. Needs `workspace`; its limits are the `desktop` block, and the voices
    // that have the tools mount a `desktop` server, which answers on the workspace's own port and bearer.
    desktop: z.boolean().default(false),
    // The head's Artifacts page (`/artifacts`): the sketches, options and diagrams an agent
    // publishes into the tenant's artifacts directory (`artifacts.dir`), opened full screen in a
    // sandboxed frame, plus the push for a new one. On: render mounts that directory read-only into
    // the head and writes `TENANT_ARTIFACTS_DIR`; the escalation service watches it and pushes
    // (so the push needs `escalation`; the page does not). Default false.
    // also `artifacts` service, the one writer of that directory, with an HTTP API
    // and an MCP endpoint over it (`src/services/artifacts`). On, it needs an `artifacts` server entry
    // (the loopback URL the service binds) and the `ARTIFACTS_API_KEY` credential (its bearer).
    artifacts: z.boolean().default(false),
    // The browser panel in the head: a fixed, collapsible right panel with every browser profile of the tenant, its
    // tabs, the picture of the tab in front and each tab's navigation history, live, replacing the per-profile browser
    // card in the chat (`browser-live` service, `src/services/browser-live/live-server.mjs`). Default false;
    // needs `browser` and `escalation`, and an `owner` on every browser mount.
    browserPanel: z.boolean().default(false),
    // The Settings area of the head and the service behind it (`settings` service,
    // `src/services/settings`): an admin changes features, voices, connectors, credentials, roles and the appearance from
    // the head, every change is a commit in the tenant's own history with its author and an undo, and the service
    // applies what needs a render, a sync or a restart. Default false; needs the `SETTINGS_API_KEY` credential (the head's bearer to the service).
    settings: z.boolean().default(false),
    // The subscription proxy (`src/providers/subscription-proxy.mjs`, a container of the compose project): the Claude and ChatGPT plans
    // an administrator signs in from the Accounts area of Settings, served to the head with no API key. A `subscription` provider needs
    // it (its endpoint points at the proxy); it may also run with no provider yet, so an account can be signed in first. Default false
    // (docs/operate/subscription-proxy.md).
    subscriptionProxy: z.boolean().default(false),
    // quick prompts under the greeting of the new chat screen, written for each person from their own conversations, open runs,
    // schedules and memory by a background job of the head. Default false; with it off the screen shows no prompts and nothing runs.
    quickPrompts: z.boolean().default(false),
    // Vera's own rounds (docs/develop/head/new-chat.md, "Initiative"): she looks for what is new and prepares work for each person. An administrator
    // switches it for the installation, a person only for themselves; off here is off for everyone. Read live by the head, so no restart.
    // Default false. The check for news follows these; a round records matters and prepares drafts, which the new chat screen shows.
    initiative: z.boolean().default(false),
    // The voices' animated faces (the head's `components/Face`). On by default, since every installation's root voice gets one
    // (`docs/develop/decisions.md`, "The voices have faces"); off, the head draws the pictures as before and no person is offered the
    // face. Each person can also turn it off for themselves, in their device preferences.
    face: z.boolean().default(true),
    // The installation checks itself every minute (`doctor`'s container, ingress and connector checks) and pushes the owner once when
    // something breaks (two checks in a row) and once when it works again, with the check's own words; Settings shows the last result. Default
    // false. It runs as the `self-monitor` compose service, and it needs `access.ownerUserId`, the person whose devices it pushes to, to say anything.
    selfMonitor: z.boolean().default(false),
    // `code` service, Vera Code (`src/services/code`, docs/develop/servers/code.md): the one holder of the tracker's
    // credentials, of the claims and of the queue of delegated cards. Default false; off, the compose project has
    // no trace of it. Its settings are the `code:` block.
    code: z.boolean().default(false),
    // `code-reader` service, a read-only copy of each repository a project links, for its chats to read (`src/services/code-reader`,
    // docs/develop/servers/code-reader.md). Default false. Needs `settings`, which holds the GitHub access, and the `CODE_READER_API_KEY`
    // credential (the reader's bearer). Its limits are the `codeReader:` block.
    codeReader: z.boolean().default(false),
    // A chat runs a command on a throwaway copy of a linked repository, in the workspace's sandbox (`repo_check`, docs/develop/servers/code-reader.md,
    // "Running a check"). Default false. Needs `codeReader` and `workspace`. Its limits and the registries it may read are `workspace.checks`.
    codeChecks: z.boolean().default(false),
    // Apps and programs outside Vera may be let in (docs/develop/outside-doors.md). Default false; paired machines are not touched by it. What may be
    // opened is the `outside:` block, `servers[].outside` and `voices[].outside`.
    outside: z.boolean().default(false),
    // People make teams and invite to them (docs/develop/decisions.md, "Roles add"). Not built: the key is read so that the release that writes it can be rolled
    // back to this one. No default, so a file that does not say it loads as it did.
    teams: z.boolean().optional(),
  })
  .strict();

// The most each function may be opened to outside Vera, and for how long (`features.outside`, `outside.mjs`). A level left out is "as today".
const OutsideSchema = z
  .object({
    maxDays: z.number().int().min(1).max(MAX_OUTSIDE_DAYS).default(MAX_OUTSIDE_DAYS),
    // Whether a person may make a program key that never ends (`api/server/services/outside/programKeys.js`).
    keysWithoutEnd: z.boolean().default(false),
    memory: z.enum(KEPT_LEVELS).optional(),
    skills: z.enum(KEPT_LEVELS).optional(),
    projects: z.enum(KEPT_LEVELS).optional(),
    personalConnectors: z.enum(LEVELS).optional(),
  })
  .strict();

// The code reader's own settings (`features.codeReader`, docs/develop/servers/code-reader.md). Every field has a default.
export const DEFAULT_CODE_READER_PORT = 8337;
const CodeReaderSchema = z
  .object({
    port: z.number().int().min(1024).max(65535).optional(),
    diskGiB: z.number().int().min(1).max(2000).default(20),
    repositoryGiB: z.number().int().min(1).max(500).default(4),
    keepDays: z.number().int().min(1).max(3650).default(30),
    // What each reader of one `repo_research` run may spend, and how many there may be (docs/develop/servers/code-reader.md, "Research").
    research: z
      .object({
        readers: z.number().int().min(1).max(5).default(3),
        calls: z.number().int().min(2).max(12).default(6),
        tokens: z.number().int().min(10_000).max(500_000).default(60_000),
        // Under the server entry's `timeout` (10 minutes), which the run must end within.
        seconds: z.number().int().min(30).max(480).default(240),
        usd: z.number().min(0.01).max(20).default(0.5),
      })
      .strict()
      .prefault({}),
  })
  .strict();

/** The `codeReader:` block as the reader's copies take it (`services/code-reader/copies.mjs`). */
export function codeReaderLimits(tenant) {
  const { diskGiB, repositoryGiB, keepDays } = tenant.codeReader;
  return { totalBytes: diskGiB * 1024 ** 3, repositoryBytes: repositoryGiB * 1024 ** 3, idleMs: keepDays * 24 * 3600_000 };
}

// Vera Code's own settings (`features.code`, docs/develop/servers/code.md). Every field has a default.
export const DEFAULT_CODE_PORT = 8329;
/** The port of the planning service (`features.planning`, docs/develop/servers/planning.md). */
export const DEFAULT_PLANNING_PORT = 8338;
export const PLANNING_CREDENTIAL = "PLANNING_API_KEY";
const CODE_ID = /^[a-z0-9][a-z0-9-]*$/;
const codeId = () => z.string().regex(CODE_ID, "an id is lowercase letters, digits and hyphens, like `personal-linear`");
const CodeInstallationSchema = z
  .object({
    id: codeId(),
    // The tracker this installation of the Vera agent is in.
    tracker: z.enum(["linear", "github", "jira"]),
    // A Jira site, as people open it: `https://acme.atlassian.net`.
    site: z.url({ protocol: /^https$/ }).optional(),
    // Vera's app in that tracker. Each name is an entry of `credentials` and only the code service is given them: for Linear the OAuth app
    // (`actor=app`) with its client id and secret, for GitHub a GitHub App with its id (not a credential) and private key; both with the
    // signing secret of its webhook. For Jira the scoped API token of a service account, and no webhook.
    app: z.object({ token: nonEmpty().optional(), clientId: nonEmpty().optional(), clientSecret: nonEmpty().optional(), appId: z.union([nonEmpty(), z.number().int().positive()]).optional(), privateKey: nonEmpty().optional(), webhookSecret: nonEmpty().optional() }).strict(),
    // Who may start work, by the address of their tracker account, on GitHub by their login or in Jira by their account id; `person` is who they are in Vera when it differs.
    // Unset, on Linear: the installation's owner alone.
    delegators: z
      .array(z.object({ email: emailAddress("a delegator's email must be an email address").optional(), login: nonEmpty().optional(), accountId: nonEmpty().optional(), person: emailAddress("a delegator's person must be an email address").optional() }).strict())
      .default([]),
    // Near the plan's cap on unarchived cards: at `at` of them, archive the oldest finished ones down to `downTo`. Unset, nothing is archived.
    archiveDone: z
      .object({ at: z.number().int().positive(), downTo: z.number().int().positive() })
      .strict()
      .refine((a) => a.downTo < a.at, { message: "downTo must be less than at", path: ["downTo"] })
      .optional(),
  })
  .strict()
  .superRefine((installation, ctx) => {
    const { tracker } = installation;
    const parts = { linear: ["clientId", "clientSecret", "webhookSecret"], github: ["appId", "privateKey", "webhookSecret"], jira: ["token"] }[tracker];
    for (const key of parts) if (installation.app[key] === undefined) ctx.addIssue({ code: "custom", path: ["app", key], message: `a ${tracker} installation needs app.${key}` });
    for (const key of Object.keys(installation.app)) if (!parts.includes(key)) ctx.addIssue({ code: "custom", path: ["app", key], message: `app.${key} is not part of a ${tracker} installation` });
    if ((tracker === "jira") !== (installation.site !== undefined)) ctx.addIssue({ code: "custom", path: ["site"], message: tracker === "jira" ? "a jira installation needs its site" : "only a jira installation has a site" });
    const who = { linear: [["email"], "a delegator has the email of their tracker account"], github: [["login", "person"], "a GitHub delegator has a login and a person (their address in Vera)"], jira: [["accountId", "person"], "a Jira delegator has an accountId and a person (their address in Vera)"] }[tracker];
    installation.delegators.forEach((delegator, i) => {
      if (who[0].some((key) => !delegator[key])) ctx.addIssue({ code: "custom", path: ["delegators", i], message: who[1] });
    });
    const github = tracker === "github";
    if (github && installation.archiveDone) ctx.addIssue({ code: "custom", path: ["archiveDone"], message: "GitHub has no cap on cards, so nothing is archived" });
    if (tracker === "jira" && installation.archiveDone) ctx.addIssue({ code: "custom", path: ["archiveDone"], message: "Jira has no cap on cards, so nothing is archived" });
  });

/**
 * What the name of a credential Settings makes for Vera Code starts with. A connector or a model provider makes only `CONN_` names, so none
 * of theirs can be one of these; a key of this family that nothing outside `code` names is never a line of the head's environment.
 */
export const CODE_REF_PREFIX = "VERA_CODE_";

/** The names of `credentials` an installation's app points at: every value but the App's id. */
export const appCredentials = (app) => Object.entries(app).filter(([key]) => key !== "appId").map(([, ref]) => ref);
// What the service does with a card whose handoff passed. Full automation up to the preview is the default; production is asked.
const deliveryMode = z.enum(["auto", "ask", "never"]);
const isPublicTarget = (url) => {
  try {
    parseTarget(url);
    return true;
  } catch {
    return false;
  }
};
// How a release of a step is verified (docs/develop/servers/code.md, "Verification"). Unset, the step ends when its trigger is accepted.
const CodeVerifySchema = z
  .object({
    check: z.string().refine(isPublicTarget, "a public http(s) address, with no credentials in it"),
    status: z.number().int().min(100).max(599).default(200),
    // Whether the answer must contain the released version: the tag, or the released commit's first seven characters.
    version: z.boolean().default(false),
    withinMin: z.number().int().min(1).max(120).default(10),
    onFail: z.enum(["revert-pr", "notify"]).default("revert-pr"),
  })
  .strict()
  .optional();
const step = (triggers, mode) =>
  z
    .object({ trigger: z.string().regex(triggers, "not a trigger of this step").default("none"), mode: deliveryMode.default(mode), verify: CodeVerifySchema })
    .strict()
    .refine((s) => !(s.verify && s.trigger === "pr"), { path: ["verify"], message: "a pull request's own preview releases nothing, so there is nothing to verify" })
    .prefault({});
const CodeDeliverySchema = z
  .object({
    merge: deliveryMode.default("auto"),
    method: z.enum(["merge", "squash", "rebase"]).default("merge"),
    preview: step(/^(none|pr|branch:[\w./-]+|workflow:[\w.-]+)$/, "auto"),
    production: step(/^(none|workflow:[\w.-]+|branch:[\w./-]+|tag:[\w./{}-]+)$/, "ask"),
  })
  .strict()
  .prefault({});

// What happens to a bug or an idea a run finds beside its card, per kind. Unset, a high or blocking bug is filed and everything else is asked.
const findingMode = z.enum(["auto", "ask", "never"]);
const CodeFindingsSchema = z
  .object({
    bug: findingMode.optional(),
    feature: findingMode.optional(),
    improvement: findingMode.optional(),
    debt: findingMode.optional(),
    perRun: z.number().int().min(0).optional(),
    perDay: z.number().int().min(0).optional(),
  })
  .strict()
  .prefault({});

// A tracker project Vera Code works: its repositories, the GitHub token the service reads and delivers with, and the proof a handoff needs.
const CodeProjectSchema = z
  .object({
    id: codeId(),
    // The id of the entry of `code.installations` its cards come from.
    installation: nonEmpty(),
    // The key of the tracker's team whose cards are this project's. Unset: the installation's cards that no other project names. In Jira it is
    // the project's key, and required.
    team: nonEmpty().optional(),
    // A label of the tracker's, by name (`group/name` for one of a group), that says a card of the team is this project's: what lets several
    // projects share a team. Where one is set, a card without it is refused. Linear and Jira only.
    label: nonEmpty().optional(),
    // The tracker's own names. `rework`, in Linear or Jira: a card moved there starts over. The others are Jira's transitions (or the statuses they
    // lead to), taken when a run starts, at the handoff and after the merge.
    states: z.object({ started: nonEmpty().optional(), review: nonEmpty().optional(), done: nonEmpty().optional(), rework: nonEmpty().optional(), ready: nonEmpty().optional() }).strict().optional(),
    // The language of what is written on its cards, pull requests and commits; `auto` reads it from each card (`services/code/language.mjs`).
    language: z.enum(["auto", "en", "it"]).default("auto"),
    // Whether Vera takes the project's ready cards by herself, as if the installation's person had delegated them (`services/code/ready.mjs`).
    // Ready is Linear's state type "unstarted", in Jira `states.ready` or else the To Do category without the backlog, on GitHub the label below.
    takeReady: z.boolean().default(false),
    // GitHub only: the label that says an issue is ready. `vera` itself delegates, so it is not this one.
    readyLabel: nonEmpty().optional(),
    repos: z
      .array(z.object({ repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "a GitHub repository is `owner/name`"), branch: nonEmpty().default("main") }).strict())
      .min(1),
    // The name, in `credentials`, of the GitHub token of those repositories.
    credential: nonEmpty(),
    // The project's own checks, each a command that must pass on the last commit of a handoff.
    checks: z.array(nonEmpty()).default([]),
    proofs: z.object({ ui: z.literal("screenshots").optional() }).strict().prefault({}),
    // False for a repository with no CI: a handoff then needs no check of GitHub to have reported.
    ci: z.boolean().default(true),
    // How many times a failed check, a review or a reply brings a card back to its pull request before the person is asked (`docs/develop/servers/code.md`).
    rounds: z.number().int().min(0).max(20).default(3),
    delivery: CodeDeliverySchema,
    findings: CodeFindingsSchema,
    // How the agent of this project's runs is configured, over `code.agent`: the runner compiles it and refuses a key it does not know.
    agent: z.record(z.string(), z.unknown()).default({}),
    // For a repository whose tests start containers: the run's container gets the wider posture (docs/develop/servers/run-container.md).
    nestedContainers: z.boolean().default(false),
    // The run image with headless Chromium, for a project whose work shows on screen.
    chrome: z.boolean().default(false),
    // What a run of this project needs of memory: its container gets this limit, and only a machine whose engine has as much takes it. Unset, any
    // machine, with the runner's own limit.
    memoryMb: z.number().int().min(512).optional(),
    // The names of the person's machines that take this project's cards first, in this order. Any other that can takes them when those are not asking.
    runners: z.array(nonEmpty()).default([]),
    // The most cards of this project worked at once, on all machines together (`code.limits.atOnce` still holds). Unset, the total alone.
    atOnce: z.number().int().min(1).max(64).optional(),
    // Who pays for a run's model calls: one provider of `models.providers`, and on a plan optionally one account. Unset, the delegator's own grants decide.
    pays: z.object({ provider: nonEmpty(), account: nonEmpty().optional() }).strict().optional(),
  })
  .strict();
// How many cards are worked at once: in all, and on a machine by its name in Vera. The lowest of these, the project's `atOnce` and the
// machine's own `--capacity` applies at each choice; lowering one stops no card in hand. Cards of one repository merge one at a time, each
// brought up to date first (`services/code/delivery.mjs`).
const CodeLimitsSchema = z
  .object({
    atOnce: z.number().int().min(1).max(64).default(1),
    machines: z.array(z.object({ name: nonEmpty(), atOnce: z.number().int().min(1).max(16) }).strict()).default([]),
  })
  .strict()
  .prefault({});
const CodeSchema = z
  .object({
    port: z.number().int().min(1024).max(65535).default(DEFAULT_CODE_PORT),
    limits: CodeLimitsSchema,
    installations: z.array(CodeInstallationSchema).default([]),
    projects: z.array(CodeProjectSchema).default([]),
    agent: z.record(z.string(), z.unknown()).default({}),
    // The installation's GitHub App (`github-app.mjs`): its id, and the name in `credentials` of its private key, which only the code and the
    // Settings services are given. A run is given tokens of it for one repository; a project's own `credential`, which delivers, never reaches a
    // run. It also reads the repositories a project links, with or without Vera Code, once it has the two values a person signs in to it with
    // (`clientId`, and `clientSecret` as a name in `credentials`; docs/develop/servers/code-access.md). `slug` is its name in github.com/apps/<slug>.
    githubApp: z
      .object({ appId: z.union([z.number().int().positive(), nonEmpty()]), privateKey: nonEmpty(), slug: nonEmpty().optional(), clientId: nonEmpty().optional(), clientSecret: nonEmpty().optional() })
      .strict()
      .refine((app) => Boolean(app.clientId) === Boolean(app.clientSecret), { message: "set clientId and clientSecret together", path: ["clientSecret"] })
      .optional(),
    // Run images other than the release's (an installation made from a checkout has no release to name one).
    image: nonEmpty().optional(),
    imageChrome: nonEmpty().optional(),
    // What those images are built for. The release's are built for both.
    imageArchitectures: z.array(z.enum(["amd64", "arm64"])).min(1).default(["amd64", "arm64"]),
  })
  .strict();

// How often Vera looks for something new (`features.initiative`), in minutes.
export const INITIATIVE_EVERY = Object.freeze({ "30m": 30, "1h": 60, "3h": 180, "1d": 1440 });
const InitiativeSchema = z.object({ every: z.enum(Object.keys(INITIATIVE_EVERY)).default("1h") }).strict();

// The quick prompts' own settings (`features.quickPrompts`). Every field has a default.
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

// The MCP server names `render-librechat.mjs` mounts only when their gating feature is on,
// and the schema's own load-time cross-check below refuses a voice that mounts one
// while its feature is off, naming the voice and the server. A server name absent here is not
// feature-gated at all: its presence is entirely the tenant's own `servers:` list. A memory server is gated by
// `features.memory` whatever its name: use `featureOf(server)`, which knows both.
export const SERVER_FEATURE = {
  escalation: "escalation",
  browser: "browser",
  skills: "skills",
  watch: "watch",
  pages: "pages",
  projects: "projects",
  planning: "planning",
  artifacts: "artifacts",
  workspace: "workspace",
  desktop: "desktop",
  code: "code",
  "code-reader": "codeReader",
};

/** The `features` flag that gates `server`, or undefined: a memory server by its `memory` field, any other by its name. */
/** `projects` is a likely name for somebody else's server too: only the one with this service's bearer is the product's. */
export const isProjectsService = (server) => server.name === "projects" && server.auth?.ref === "PROJECTS_API_KEY";
export { isCodeReaderService, isCodeService, isDesktopService, isPlanningService };
/** The names a third party's server may carry too: only the one with the service's own bearer is the product's. */
const NAMED_BY_BEARER = { projects: isProjectsService, code: isCodeService, "code-reader": isCodeReaderService, planning: isPlanningService, desktop: isDesktopService };
export const featureOf = (server) => {
  if (server.memory) return "memory";
  if (NAMED_BY_BEARER[server.name]?.(server) === false) return undefined;
  return SERVER_FEATURE[server.name];
};

// Every `features` flag this schema accepts, in declaration order: the fixed list every command that reports or writes
// one entry per flag (`doctor`'s per-feature skip lines; the install scaffold) walks, so a flag added to
// `FeaturesSchema` above is only forgotten in one place if it is never added here too.
export const FEATURE_KEYS = Object.keys(FeaturesSchema.shape);

/** The credential name of the workspace service's bearer. */
export const WORKSPACE_CREDENTIAL = "WORKSPACE_API_KEY";
/** The tools of the workspace that change files and ask for nothing unless the tenant says so: `workspace_delete` and `workspace_run` act on the calling voice's own folder,
 * where the trash undoes what they delete, and Vera asks only before what cannot be taken back (the owner's rule of 2026-12-16, docs/develop/decisions.md). A tenant that wants a card
 * names the tool in the server's `writeTools` (or `approval.ask`): the head strips the server name, so `delete` renders the key `delete_mcp_workspace`. */
export const WORKSPACE_OPTIONAL_WRITE_TOOLS = ["delete", "run"];

/** The credential name of the artifacts service's bearer, and the one tool that deletes an artifact (it needs the approval card). */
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

import { IngressSchema, MemorySchema, checkComposeProfile } from "./compose-profile.mjs";

// Where and how this tenant's installation is reached. Vera has one way to run, the compose installation: every service of the product is a compose service and a
// reverse proxy of its own terminates TLS (`ingress`).
const DeploySchema = z
  .object({
    // How the head is reached from outside the box; unset means `{ kind: acme }`.
    ingress: IngressSchema.optional(),
  })
  .strict();

// A relative credential ref (either form) containing a `..` path segment: refused at load
// time regardless of which root it eventually resolves under, since the whole point
// of a configurable `credentialRoot` is a boundary a ref cannot climb out of.
function hasParentTraversal(relPath) {
  return relPath.split(/[\\/]+/).some((segment) => segment === "..");
}

// The out-of-band inbox push route, a fork-only route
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
    // The email of that user, so a service that knows a person by email (the owner of a browser profile) can find
    // their user id and so their sender. Optional; with several users, name it on every sender.
    email: emailAddress("an inbox sender email must be an email address").optional(),
  })
  .strict();

const InboxSchema = z
  .object({
    senders: z.array(InboxSenderSchema).min(1),
  })
  .strict();

// How long a conversation survives. `conversationsDays` maps onto LibreChat's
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

// The image a sandbox run executes in. `image` is an administrator's own image (a reference, a digest reference by preference) and replaces the release's; `chrome`
// asks for the variant with headless Chrome, which is not pulled otherwise.
const SandboxSchema = z
  .object({
    image: z.string().regex(/^[a-zA-Z0-9][^\s]*$/, "image is an image reference: no leading '-', no whitespace").optional().describe("An image to run sandbox runs in instead of the release's. Unset, the release's own, pinned by digest."),
    chrome: z.boolean().default(false).describe("Use the sandbox image that has headless Chrome. Ignored when `image` is set."),
  })
  .strict();

// The caps of the sandbox runs of the workspace service (docs/develop/servers/workspace.md, "Running code"). The default of each is what a person gets; the bound is the ceiling an administrator can raise it to, and
// the docker guard of the sandbox enforces the value set here, never more. `memoryMb` is for one run, `totalMemoryMb` for every run at once on the box.
const WorkspaceJobsSchema = z
  .object({
    cpus: z.number().min(0.5).max(4).default(2).describe("CPUs one run may use."),
    memoryMb: z.number().int().min(256).max(8192).default(2048).describe("Memory one run may use, in MiB. It has no swap: a run past it is stopped."),
    timeoutSeconds: z.number().int().min(10).max(1800).default(300).describe("The longest a run may last, in seconds. A run past it is stopped."),
    outputMb: z.number().int().min(1).max(2048).default(500).describe("What a run may print, in MiB. A run past it loses the oldest lines."),
    homeMb: z.number().int().min(100).max(51200).default(5120).describe("The size a person's home for one agent may reach, in MiB. Over it, the caches are cleared before the next run."),
    concurrentPerPerson: z.number().int().min(1).max(8).default(2).describe("Runs one person may have going at once."),
    totalMemoryMb: z.number().int().min(512).max(32768).default(4096).describe("Memory, in MiB, that every run on the box may use at once. A run that would pass it is refused."),
  })
  .strict()
  .refine((jobs) => jobs.memoryMb <= jobs.totalMemoryMb, { path: ["memoryMb"], message: "memoryMb is for one run and cannot be more than totalMemoryMb, the memory of all of them" });

// The checks of a project's code (`features.codeChecks`, docs/develop/servers/code-reader.md, "Running a check"): sandbox runs held to the caps of
// `jobs` above and to these. `registries` are the only hosts such a run reaches, over HTTPS and to read.
const WorkspaceChecksSchema = z
  .object({
    registries: z
      .array(z.string().trim().toLowerCase().regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/, "a registry is a host name, such as registry.npmjs.org"))
      .max(20)
      .default(["registry.npmjs.org", "registry.yarnpkg.com", "pypi.org", "files.pythonhosted.org"])
      .describe("The package registries a check may read, over HTTPS. Empty, a check has no network."),
    npmAudit: z.boolean().default(false).describe("Let a check ask npm about known vulnerabilities, which sends npm the list of the dependencies."),
    concurrentPerProject: z.number().int().min(1).max(4).default(1).describe("Checks one project may have going at once."),
    diskMb: z.number().int().min(512).max(32768).default(4096).describe("The disk one check may use, in MiB: the copy, what it installs and what it writes."),
  })
  .strict();

const WorkspaceSchema = z.object({ jobs: WorkspaceJobsSchema.prefault({}), checks: WorkspaceChecksSchema.prefault({}) }).strict();

// The throwaway desktops of the workspace service (`features.desktop`, docs/develop/servers/desktop-container.md). One desktop at once by default: each may take `memoryMb` of the box.
const DesktopSchema = z
  .object({
    memoryMb: z.number().int().min(768).max(8192).default(1536).describe("Memory one desktop may use, in MiB. It has no swap: a desktop past it is stopped."),
    idleMinutes: z.number().int().min(1).max(120).default(10).describe("Minutes without a call of its owner after which a desktop is closed."),
    atOnce: z.number().int().min(1).max(8).default(1).describe("Desktops open at once in this installation. Another is refused until one has closed."),
  })
  .strict();

// The refill units LibreChat accepts for `balance.refillIntervalUnit`, copied from the fork's
// own enum (`packages/data-provider/src/balance.ts:1-8` on branch `product`) rather than
// imported: this repo validates the tenant file before any container ever reads it, and the
// copy is checked by `tenant.test.mjs` against a load of a bad unit. A typo'd unit fails the
// load instead of reaching LibreChat's zod parse, where it would be a startup crash far from
// the line that caused it.
const REFILL_INTERVAL_UNITS = ["seconds", "minutes", "hours", "days", "weeks", "months"];

// The per-user spend cap, rendered into LibreChat's own credit balance. The unit is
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
// `alerts` are the fractions of a window (a plan's 5 hours or week, a per-user allowance) at which the guard tells the
// administrators once per window. Never a limit: nothing is stopped at them. They are ascending, distinct, in (0, 1],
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
// the tenant's `interface:` block already carries the fixed, deployment-wide toggles,
// and no part of it is derived from a role name.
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
    // The product capabilities this role holds (`capabilities.mjs`), the voices (ids) and connectors (server
    // names) its members get, `["*"]` for every one. A member of the role marked `admin` holds everything, so
    // `checkRoles` refuses `grants` there.
    grants: z.array(z.enum(CAPABILITIES)).default([]),
    voices: z.array(nonEmpty()).min(1).default([SCOPE_ALL]),
    connectors: z.array(nonEmpty()).min(1).default([SCOPE_ALL]),
    // Whether this role's members see the voice picker. Off (the default): they see none, every new chat starts on the
    // tenant's default voice (`voices[].softDefault`, or the first voice they hold) and the head refuses a new chat on another voice
    // for them; a conversation already on another voice keeps working. On: the picker lists the voices in `voices`. Unlike
    // `grants`, `models` and `sections`, the administrator role carries it too (its members hold every voice either way).
    voicePicker: z.boolean().default(false),
    // The sections of Vera this role's members see (`capabilities.mjs`, `SECTIONS`). Unset, every section: what a
    // person saw before the list existed. An empty list is allowed (chats only). Refused on the admin role, which sees all.
    sections: z.array(z.enum(SECTIONS)).optional(),
    // The models (`<provider id>/<model id>`) this role's members may pick besides their voice's own. Empty: the voice's
    // own model only. Refused on the admin role, which may pick every model. Each reference is checked against the providers.
    models: z.array(nonEmpty()).default([]),
  })
  .strict();

// How an installation tells its users apart. Off (the default), the installation has one user, the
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
    // As `roles[].voicePicker`.
    voicePicker: z.boolean().default(false),
    // As `roles[].models`.
    models: z.array(nonEmpty()).default([]),
    // Who holds the member role beside their declared roles. Somebody in no declared role holds it without being named.
    members: z.array(z.string().email("member must be an email address")).optional(),
  })
  .strict();

/** How many days a person stays signed in when `access.sessionDays` is not set (the head's refresh token lifetime). */
export const DEFAULT_SESSION_DAYS = 90;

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
    // How many days a person stays signed in before signing in again: the lifetime of the refresh token the head hands out at sign-in
    // (`REFRESH_TOKEN_EXPIRY`). Unset, `DEFAULT_SESSION_DAYS`. A shorter lifetime narrows what a lost phone or a leaver's forgotten session can
    // do; ending a person's access (People and roles) revokes their sessions at once whatever this is.
    sessionDays: z.number().int().min(1).max(365).optional(),
    // Where agents are made. `central` (the default): the voices, edited in Settings only; nobody builds an agent in
    // the head, an administrator included. `personal`: the roles whose sections hold `agents` also build their own, beside the
    // voices; a synced voice is never editable there.
    agents: z.enum(AGENT_MODES).default("central"),
    // Set, each kind of one's own account is connected only under its permission (`capabilities.mjs`, `UNGATED_BEFORE`); unset, an installation from before
    // keeps machines, plan accounts and GitHub everybody's.
    ownAccounts: z.literal("by-permission").optional(),
    // The installation's own team, by the name its people read. Nothing shows it yet.
    team: z.object({ name: nonEmpty() }).strict().optional(),
    // The built-in member role: everyone signed in who is in no declared role, and whoever it names beside their roles.
    member: MemberAccessSchema.prefault({}),
  })
  .strict();

// Load-time role checks, run over the parsed roles:
//  - every capability name must exist in the fork's own tables (see the two constants above:
//    an unknown permission TYPE or an unknown bit is silently dropped by the upstream write
//    path, so it must fail here instead);
//  - role names must not collide with the four system roles (`GUEST` and `PERSON` are the head's built-in roles for a guest and for a person account, docs/administer/multi-user.md) or the two reserved path segments
//    (`isSystemRoleName`/`RESERVED_ROLE_NAMES`, `packages/api/src/admin/roles.ts:13-34`; a
//    collision is a 409 at create time upstream, and here the whole tenant should not load);
//  - at most one role may carry `admin: true`, and that role must carry no grants at all: its
//    members resolve against the ADMIN principal, which already holds everything.
// An address may be in several rosters: the person holds the sum (`capabilities.mjs`).
function checkRoles(tenant, ctx) {
  const seen = new Set();
  let adminRoles = 0;
  for (const [index, role] of tenant.roles.entries()) {
    const lower = role.name.toLowerCase();
    if (lower === "user" || lower === "admin" || lower === "guest" || lower === "person") {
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

    const listed = new Set();
    for (const email of role.members) {
      if (listed.has(email.toLowerCase())) ctx.addIssue({ code: "custom", path: ["roles", index, "members"], message: `${email} is listed twice in "${role.name}"` });
      listed.add(email.toLowerCase());
    }

    // `RUN_CODE` is LibreChat's code interpreter. With no `LIBRECHAT_CODE_BASEURL` its Code API is LibreChat's hosted one
    // (`getCodeBaseURL`, `@librechat/agents` `dist/esm/tools/CodeExecutor.mjs`: `https://api.librechat.ai/v1`), and this product renders no such
    // setting and runs no code service: code runs in the workspace's sandbox (`docs/develop/decisions.md`, "Vera keeps one sandbox"). Granting the bit
    // would send a person's code and files to a third party, so a role that names it does not load.
    if ((role.capabilities.RUN_CODE ?? []).length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["roles", index, "capabilities", "RUN_CODE"],
        message: `role "${role.name}" grants RUN_CODE, but this installation runs no code service: with none configured the head's code tool reaches LibreChat's hosted Code API, so no person's code or files may go there. Code runs in the workspace's sandbox (features.workspace, workspace_run); see docs/develop/decisions.md, "Vera keeps one sandbox"`,
      });
    }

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

// The load-time checks of `access`, `roles[].grants|voices|connectors`, `servers[].owner|scope`. Every refusal
// names what to change. Pages and artifacts are per person (their documents carry the user they were made for), so they
// run like the rest.
const SHARED_SERVICES = ["dispatch", "escalation", "skills", "watch", "pages", "projects", "artifacts", "workspace"];
function checkAccess(tenant, ctx) {
  const issue = (path, message) => ctx.addIssue({ code: "custom", path, message });
  const voiceIds = new Set((tenant.voices ?? []).map((v) => v.id));
  const serverNames = new Set(tenant.servers.map((s) => s.name));
  const checkLists = (path, source, label) => {
    for (const voice of source.voices ?? []) {
      if (voice !== SCOPE_ALL && !voiceIds.has(voice)) issue([...path, "voices"], `${label} lists agent "${voice}", which this tenant does not define`);
    }
    for (const server of source.connectors ?? []) {
      if (server !== SCOPE_ALL && !serverNames.has(server)) issue([...path, "connectors"], `${label} lists connector "${server}", which is not one of this tenant's servers`);
    }
  };
  checkLists(["access", "member"], tenant.access.member, "access.member");
  for (const [index, role] of tenant.roles.entries()) checkLists(["roles", index], role, `role "${role.name}"`);
  for (const [index, server] of tenant.servers.entries()) {
    if (server.owner && (server.memory || (NAMED_BY_BEARER[server.name]?.(server) ?? SHARED_SERVICES.includes(server.name)))) {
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

// A screen handoff is a tool of the browser mount that drives the profile (`--handoff-tools`, `browser-guard/handoff-tools.mjs`), not a server
// of its own: a mount that turns the tools on asks the escalation service, which serves the handoff (`/handoff/<profile>`), for the profile it drives.
const HANDOFF_PROFILE = /^[a-z0-9][a-z0-9-]{0,31}$/;
function checkHandoffMounts(tenant, ctx) {
  const issue = (path, message) => ctx.addIssue({ code: "custom", path, message });
  for (const [index, server] of tenant.servers.entries()) {
    if (server.transport.kind === "streamable-http") continue;
    if (!offersHandoff(server)) continue;
    if (!isBrowserMount(server.name)) {
      issue(["servers", index, "transport", "args"], `"${HANDOFF_TOOLS_FLAG}" belongs to a browser mount (a server named "browser" or "browser-<profile>"), not to "${server.name}"`);
      continue;
    }
    const profile = profileOfMount(server);
    if (!HANDOFF_PROFILE.test(profile)) {
      issue(["servers", index, "identity"], `browser mount "${server.name}" has "${HANDOFF_TOOLS_FLAG}" but drives the profile "${profile}", which is not a profile name the handoff service takes (lowercase letters, digits and hyphens, up to 32)`);
    }
    if (!tenant.features.escalation) {
      issue(["servers", index, "transport", "args"], `browser mount "${server.name}" has "${HANDOFF_TOOLS_FLAG}", which asks the escalation service for the handoff: this tenant needs features.escalation for it`);
    }
  }
}

// `--workspace-tools` (`guard/workspace-tools.mjs`) is switched on by the renderer for a browser mount whose voice mounts the workspace, together with the environment it needs. A tenant file that writes it
// itself would have the tools without that environment, so each would answer that it is not set up.
function checkWorkspaceMounts(tenant, ctx) {
  for (const [index, server] of tenant.servers.entries()) {
    if (!writesWorkspaceFlag(server)) continue;
    ctx.addIssue({ code: "custom", path: ["servers", index, "transport", "args"], message: `"${WORKSPACE_TOOLS_FLAG}" is added by the renderer to a browser mount whose agent mounts the workspace (features.workspace): remove it from "${server.name}"` });
  }
}

// The shape of a tenant's memory servers as a set. One archive per person means exactly one personal server (the one that names the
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
    issue(["servers", personal[1].index], `a tenant has exactly one memory server per role, found ${personal.length} with memory: personal (${personal.map(({ server }) => `"${server.name}"`).join(", ")}): mount the one on every agent that needs it, and name a client agent's client with voices[].client (the memory gate tags its writes)`);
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

// Where a tenant's learned skills live and how the loop that writes them is bounded.
// Every number under `limits` and `learner` is optional here on purpose: the defaults belong to
// `src/services/skills` (`DEFAULT_LIMITS`, `LEARNER_DEFAULTS`), which is the code that enforces
// them, and a tenant file only names what it changes.
const SkillsSchema = z
  .object({
    branch: nonEmpty().default("main"),
    dir: nonEmpty().optional(),
    port: z.number().int().min(1024).max(65535).default(8323),
    // The email the service authors its commits as. Optional: unset, the package uses a GitHub
    // noreply address, so a tenant never gets somebody else's identity by default.
    gitEmail: z.string().email().optional(),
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

// The product's own skill trees (`skills/shared`, `skills/head`, docs/develop/skills.md). Every field has a
// default, so the block is only written to change one. `head` mounts `shared` and `head` into the head next to the learned
// skills; `voices` narrows which voices of the tenant see the
// head's product skills at all (unset: every voice), and a skill's own `metadata.voices` narrows it further.
const SkillTreesSchema = z
  .object({
    head: z.boolean().default(true),
    voices: z.array(nonEmpty()).optional(),
  })
  .strict();

// The Artifacts page's settings (`features.artifacts`). Every field has a default, so the block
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
    // The most one request to the artifacts service, and one artifact once decoded, may carry (bytes).
    maxBytes: z.number().int().min(65536).max(268435456).default(33554432),
  })
  .strict()
  .refine((a) => a.noticeDays < a.retentionDays, { message: "noticeDays must be less than retentionDays", path: ["noticeDays"] });

// The SMTP server the head sends mail for accounts through (`docs/administer/mail.md`): invitations, password links, confirmations of an address,
// notices of a new device, of access ended and of an erasure. Absent: no mail, and every link is passed on by hand.
export const MAIL_PASSWORD_REF = "MAIL_PASSWORD";
export const MailSchema = z
  .object({
    host: z.string().trim().regex(/^[A-Za-z0-9.:_-]{1,253}$/, "a server name or address such as smtp.example.com").describe("The SMTP server's name, such as `smtp.example.com`."),
    port: z.number().int().min(1).max(65535).default(587).describe("Its port: 587 with STARTTLS, 465 with TLS."),
    security: z.enum(["starttls", "tls", "none"]).default("starttls").describe("`starttls`: the connection is upgraded to TLS, or nothing is sent. `tls`: TLS from the first byte. `none`: no TLS, for a relay on the same machine or network."),
    from: emailAddress("mail.from is an email address").describe("The address the mail comes from."),
    user: z.string().trim().min(1).max(320).optional().describe("The name the server asks for, when it asks: its password is then the credential `MAIL_PASSWORD`."),
    dkimSelector: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/, "a DKIM selector is letters, digits, dots, hyphens and underscores").optional().describe("The DKIM selector the mail service gave, so its record can be checked."),
  })
  .strict()
  .refine((mail) => !(mail.security === "none" && mail.user !== undefined && !["localhost", "127.0.0.1", "::1"].includes(mail.host)), { message: "a password is not sent without TLS: use starttls or tls, or a server on this machine", path: ["security"] });

// Where the head keeps the files of its people (`docs/develop/servers/file-storage.md`). Absent or `kind: local`: on the host, as ever. `kind: s3`: in the
// installation's own bucket. A voice's avatar always stays on the host (it is written into the head's static config, which a signed link would
// outlive), so `types` names only the other kinds of file. The static key, when there is one, is two names in `credentials`; absent, the head's
// AWS SDK finds the instance or pod role itself.
export const S3_BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const FILE_TYPES = ["image", "document", "skills"];
export const FilesStorageSchema = z
  .object({
    kind: z.enum(["local", "s3", "azure-blob"]).default("local").describe("`local`: the files stay on the host. `s3`: they go to the bucket below. `azure-blob`: to a private container of an Azure storage account."),
    account: z.string().regex(/^[a-z0-9]{3,24}$/, "a storage account name is 3 to 24 lowercase letters and digits").optional().describe("Azure: the storage account, reached with the machine's Managed Identity."),
    container: z.string().regex(/^[a-z0-9](?:[a-z0-9]|-(?!-)){1,61}[a-z0-9]$/, "a container name is 3 to 63 lowercase letters, digits and single hyphens").optional().describe("Azure: the container, `files` unless set. It is private."),
    connectionString: nonEmpty().optional().describe("Azure: the name, in `credentials`, of a connection string, instead of Managed Identity."),
    bucket: z.string().regex(S3_BUCKET_NAME, "a bucket name is 3 to 63 lowercase letters, digits, dots and hyphens").optional(),
    region: z.string().regex(/^[a-z]{2,}(?:-[a-z0-9]+)+$/, "a region such as eu-central-1").optional(),
    endpoint: z.string().trim().optional().describe("Another S3-compatible store's address (an origin: https://<host>[:port]). Unset: AWS."),
    forcePathStyle: z.boolean().optional().describe("Address the bucket by path and not by host name, which MinIO and most compatible stores need."),
    urlExpirySeconds: z.number().int().min(300).max(604800).default(600).describe("How long a signed link to a file lives, in seconds. The head signs a new one each time a chat is read, so it is short by default: a link is a bearer URL and outlives whatever is revoked while it lives."),
    types: keyedRecord(FILE_TYPES, z.enum(["local", "s3", "azure-blob"])).optional().describe("A kind of file that stays on the host (or goes to the bucket) whatever `kind` says."),
    credentials: z
      .object({ accessKeyId: nonEmpty(), secretAccessKey: nonEmpty() })
      .strict()
      .optional()
      .describe("The names, in `credentials`, of the bucket user's access key id and secret. Unset: the head uses the instance or pod role."),
  })
  .strict()
  .superRefine((files, ctx) => {
    const S3_KEYS = ["bucket", "region", "endpoint", "forcePathStyle", "credentials"];
    const AZURE_KEYS = ["account", "container", "connectionString"];
    const refused = files.kind === "local" ? [...S3_KEYS, ...AZURE_KEYS, "types"] : files.kind === "s3" ? AZURE_KEYS : S3_KEYS;
    for (const key of refused) {
      if (files[key] !== undefined) ctx.addIssue({ code: "custom", path: [key], message: `storage.files.${key} does not go with kind: ${files.kind}` });
    }
    for (const [type, kind] of Object.entries(files.types ?? {})) {
      if (kind !== "local" && kind !== files.kind) ctx.addIssue({ code: "custom", path: ["types", type], message: `storage.files.types.${type} is local or ${files.kind}, the one store this installation has` });
    }
    if (files.kind === "local") return;
    if (files.kind === "azure-blob") {
      if (files.account === undefined && files.connectionString === undefined) ctx.addIssue({ code: "custom", path: ["account"], message: "storage.files with kind: azure-blob needs account (reached with Managed Identity) or connectionString" });
      return;
    }
    for (const key of ["bucket", "region"]) {
      if (files[key] === undefined) ctx.addIssue({ code: "custom", path: [key], message: `storage.files.${key} is required with kind: s3` });
    }
    if (files.endpoint !== undefined) {
      let ok = false;
      try {
        const url = new URL(files.endpoint);
        // `http` only on a loopback host (a trial against a store on this machine): a signed link on any other `http` address is mixed content on an `https` head.
        ok = url.origin === files.endpoint && (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)));
      } catch {
        // not a URL: refused below
      }
      if (!ok) ctx.addIssue({ code: "custom", path: ["endpoint"], message: `storage.files.endpoint "${files.endpoint}" is not an origin: write https://<host>[:port], in lowercase, with no path, credentials, query or trailing "/" (http only for a store on this machine)` });
    }
  });
const StorageSchema = z.object({ files: FilesStorageSchema.optional() }).strict();

// Where else a person's documents may come from, besides their own device. `sharepoint`: the SharePoint and OneDrive file picker of a company on
// Microsoft 365 (`docs/administer/sign-in.md`, "SharePoint files"). Only `<name>.sharepoint.com`: the issuer of an `entra` sign-in is the public cloud's too.
const DocumentsSchema = z
  .object({
    sharepoint: z
      .object({
        url: z
          .string()
          .regex(/^https:\/\/[a-z0-9][a-z0-9-]*\.sharepoint\.com$/, "the company's SharePoint address, such as https://example.sharepoint.com (no path, no trailing slash)"),
      })
      .strict()
      .optional(),
  })
  .strict();

// How a shared chat behaves on this installation (`roles[].grants: [sharing]` decides who may share, `docs/administer/multi-user.md`). `expiryDays` is
// how long a link to a chat stays open after it is made or updated; its owner can renew it, and remove that end where signed-in people alone open it.
// The block is only written to change the default. `publicLinks` (off unless written) lets a role with `sharing.public` open a chat to anyone who has the link, without signing in,
// which always ends after that long (`docs/develop/decisions.md`, "Chats are shared inside the installation").
// A guest (`roles[].grants: [sharing.guests]`, `docs/administer/multi-user.md`, "Guests") is an account from outside the installation that reads what was shared with it and
// stops working on its own: `guestDays` is how long one lasts unless its inviter picks another length, `guestMaxDays` the longest an inviter may pick, and
// `guestsPerPerson` how many guests one person may have at a time (agreed 20 December 2026: 30, 90 and 10).
const SharingSchema = z
  .object({
    expiryDays: z.number().int().min(1).max(365).default(30),
    publicLinks: z.boolean().default(false),
    guestDays: z.number().int().min(1).max(365).default(30),
    guestMaxDays: z.number().int().min(1).max(365).default(90),
    guestsPerPerson: z.number().int().min(1).max(100).default(10),
  })
  .strict()
  .refine((s) => s.guestDays <= s.guestMaxDays, { message: "guestDays must not be more than guestMaxDays", path: ["guestDays"] });

// The Settings service's own settings (`features.settings`). Every field has a default.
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

// The container browsers' block shape and cross-field rules live with the code that reads them.
import { ContainerBrowserSchema, checkContainerBrowser } from "../browsers/config.mjs";
import { followCatalogReads } from "./catalog-reads.mjs";

// The language of the head. `default` is what a person with no choice of their own
// (no cookie, no stored setting) is shown, before the browser's language: the render writes it
// where the client reads it first (`TENANT_DEFAULT_LOCALE`, docs/self-host/tenants.md). `supported` is
// the set of languages the tenant claims the head and its text are fit for, and must hold the
// default. Both are checked against the locales the head ships (`client-locales.mjs`), so a tag
// the head cannot show fails `veractl render` instead of opening in English. The old string
// form (`locale: it-IT`) still loads and means `{ default: it-IT, supported: [it-IT] }`.
const LocaleSchema = z.preprocess(
  (value) => (typeof value === "string" ? { default: value, supported: [value] } : value),
  z
    .object({
      default: nonEmpty(),
      supported: z.array(nonEmpty()).min(1),
      // The zone a new schedule starts in and every voice is told the time in, when the people of this deployment share one. Absent: the person's own browser's.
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

export const TenantSchema = z
  .object({
    id: nonEmpty(),
    persona: PersonaSchema,
    // The person this deployment answers to, by the name Vera uses for them in
    // the texts it writes to the voice and to their phone (`escalation/*`, via the phrasebook).
    // Optional: a tenant without it is addressed as "the owner", never by someone else's name.
    owner: z.object({ name: nonEmpty() }).strict().optional(),
    brand: BrandSchema,
    domain: nonEmpty(),
    // Other hostnames that serve the same head (a retired or alternate name that still reaches it). Optional.
    domainAliases: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.?$/, "a hostname is lower-case letters, digits, dots and hyphens")).default([]),
    locale: LocaleSchema,
    legal: LegalSchema,
    welcome: translatable(),
    // The line shown at the foot of the interface, naming the tenant and the product.
    // Rendered as `CUSTOM_FOOTER` in librechat.env, the fork's only live footer
    // path: `interfaceSchema` has no `customFooter` key and strips one from librechat.yaml.
    footer: translatable(),
    // The account menu's Help/FAQ link, beside the product's guide. Optional with no default:
    // unset, the `HELP_AND_FAQ_URL` block is dropped from the rendered env and the menu has no
    // such row; `/` says the same (AccountSettings.tsx's `hasHelpFaq`).
    helpUrl: nonEmpty().optional(),
    auth: AuthSchema,
    models: ModelsSchema,
    servers: z.array(ServerSchema),
    voices: z.array(VoiceSchema),
    features: FeaturesSchema,
    // ref -> path under the box's credentials directory for this tenant (an install-time
    // setting, `<clients dir>/<tenant id>/`), OR (for a credential whose real file
    // lives outside that flat layout, e.g. a sibling tenant's directory) `{ path: "<rel-to-clients-root>" }`. Names
    // and paths only, never a value: the loader rejects a file that carries a value instead
    // (see `CREDENTIAL_VALUE_PATTERN` above).
    credentials: z.record(z.string(), z.union([nonEmpty(), z.object({ path: nonEmpty() }).strict()])),
    // The keys a paired machine reads through the head, by name (`SecretSchema`). Optional: an installation that grants none has none.
    secrets: z.record(z.string().regex(SECRET_NAME, "a secret is named in lowercase letters, digits and hyphens"), SecretSchema).optional(),
    // How long the escalation service keeps the gates it holds (`src/services/escalation/gate-store.mjs`):
    // a question nobody answers is closed as expired after `pendingTtlHours`, an answered one is
    // deleted after `resolvedTtlDays`.
    gates: z
      .object({
        pendingTtlHours: z.number().int().min(1).max(720).default(48).describe("Hours before an unanswered question is closed as expired. Vera Code's questions do not expire."),
        resolvedTtlDays: z.number().int().min(1).max(365).default(7).describe("Days an answered question is kept before it is deleted."),
      })
      .strict()
      .prefault({}),
    // required when `features.browser` is on (checked by `checkContainerBrowser`):
    // a client voice's Chrome in a hardened container of its own, see docs/develop/servers/browser-container.md.
    containerBrowser: ContainerBrowserSchema.optional(),
    // The image sandbox runs execute in (deploy/sandbox/Dockerfile). Unset, the release's own image, pinned by digest.
    sandbox: SandboxSchema.prefault({}),
    // What the workspace service's sandbox runs may use (`features.workspace`).
    workspace: WorkspaceSchema.prefault({}),
    // The limits of the desktops (`features.desktop`).
    desktop: DesktopSchema.prefault({}),
    // The connect service of a hosted Vera (docs/develop/servers/connect.md): where the servers that sign in with Vera's app (`auth.connect`) end their sign-ins.
    // Unset, the default of an installation at home: every server signs in with its own client, directly.
    connect: z
      .object({
        url: z
          .string()
          .url()
          .refine((value) => {
            const url = new URL(value);
            return !url.username && !url.search && !url.hash && (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)));
          }, "connect.url is an https address (http only on loopback) with no credentials, query or fragment"),
      })
      .strict()
      .optional(),
    // How the installation is reached (`ingress`). A tenant file with no `deploy:` block parses as `{}`.
    deploy: DeploySchema.prefault({}),
    // The tokens->userId map render-env.mjs renders for the fork's inbox push route.
    // Optional, same as a tenant with `features.inboxPush: false` and no dispatch layer next
    // to it: no senders configured, the route answers 503.
    inbox: InboxSchema.optional(),
    // How long conversations survive, rendered into `interface` by
    // `render-librechat.mjs`. Optional with no default on purpose: LibreChat's own default is
    // `retentionMode: temporary` and 720 hours (data-provider/src/config.ts:2009 and
    // packages/data-schemas/src/utils/tempChatRetention.ts:8 in the fork), and a tenant that
    // has not decided anything should get that default from the fork rather than have an
    // unchosen decision written into its rendered config. The renderer only emits the lines
    // when this is set.
    retention: RetentionSchema.optional(),
    // What the install's memory exposes beyond the head; off unless set (`compose-profile.mjs`).
    memory: MemorySchema.optional(),
    // The per-user credit cap. Optional: a tenant that leaves it unset gets no
    // `balance:` block in the rendered `librechat.yaml`, which is LibreChat's own "balance
    // off" default (`packages/data-provider/src/config.ts:2512`). A single-owner tenant leaves it unset
    // on purpose: its cost ceiling is `features.budgetGuard`'s job, not a
    // credit cap's.
    spend: SpendSchema.optional(),
    // The tenant's own roles (names, per-feature grants, admin capabilities, member
    // emails). No roles is the shape a `sync-roles` run interprets as "nothing to assert".
    roles: z.array(RoleSchema).default([]),
    // The Settings service (`features.settings`).
    settings: SettingsSchema.prefault({}),
    // users, roles and what each may do.
    access: AccessSchema,
    // The self-learning skills service's own settings. Present exactly when
    // `features.skills` is on (the refinement below enforces both directions).
    skills: SkillsSchema.optional(),
    // The Artifacts page's own settings; used only with `features.artifacts`.
    artifacts: ArtifactsSchema.prefault({}),
    // What may be opened outside Vera and for how long; read only where `features.outside` is on.
    outside: OutsideSchema.prefault({}),
    // How long a shared chat's link stays open (`roles[].grants: [sharing]` decides who may share).
    sharing: SharingSchema.prefault({}),
    // Where the head keeps uploads, pictures and what tools hand back (`docs/develop/servers/file-storage.md`). Unset: on the host.
    storage: StorageSchema.optional(),
    // The SMTP server for account mail (`docs/administer/mail.md`). Unset: no mail is sent.
    mail: MailSchema.optional(),
    // Other sources of a person's documents (`documents.sharepoint`). Unset: none.
    documents: DocumentsSchema.optional(),
    // The browser panel's settings; read only where `features.browserPanel` is on, defaults otherwise.
    browserPanel: BrowserPanelSchema.prefault({}),
    // Vera Code's settings; read only where `features.code` is on, defaults otherwise.
    code: CodeSchema.prefault({}),
    // The code reader's settings; read only where `features.codeReader` is on.
    codeReader: CodeReaderSchema.prefault({}),
    // The quick prompts' settings; read only where `features.quickPrompts` is on, defaults otherwise.
    quickPrompts: QuickPromptsSchema.prefault({}),
    // Read only with `features.initiative`.
    initiative: InitiativeSchema.prefault({}),
    // Which of the product's skill trees the head loads; defaults load all of them.
    skillTrees: SkillTreesSchema.prefault({}),
  })
  .strict()
  .superRefine((tenant, ctx) => {
    const serverNames = new Set(tenant.servers.map((s) => s.name));
    const credentialRefs = new Set(Object.keys(tenant.credentials));

    tenant.voices.forEach((voice, index) => {
      if (voice.outside !== undefined && voice.owner !== undefined) ctx.addIssue({ code: "custom", path: ["voices", index, "outside"], message: `agent "${voice.id}" is one person's own, so it takes no \`outside\` level` });
      if (isOwnVoice(voice.id)) ctx.addIssue({ code: "custom", path: ["voices", index, "id"], message: `agent "${voice.id}": \`own-\` and 24 hex characters names a person's own agent, never an agent of the file` });
    });

    // The installation's level is for its own connectors: a service is not one, and what a person added is theirs (`outside.personalConnectors`).
    tenant.servers.forEach((server, index) => {
      if (server.outside !== undefined && (server.owner !== undefined || isOwnService(server) || isProjectsService(server))) {
        ctx.addIssue({ code: "custom", path: ["servers", index, "outside"], message: `"${server.name}" is not a connector of the installation, so it takes no \`outside\` level` });
      }
    });

    // A secret is one credential or one file of its own, a file stays under the credentials folder and no two share one; its class, roles and grants are consistent (`secret-schema.mjs`).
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

    if (anyVoiceMakesPictures(tenant) && pictureRoutes(tenant).length === 0) {
      for (const [index, voice] of tenant.voices.entries()) {
        if (voice.pictures) ctx.addIssue({ code: "custom", path: ["voices", index, "pictures"], message: `agent "${voice.id}" has pictures: true, but no provider of this tenant can make pictures: add a ChatGPT plan, an openai, vertex or google provider, or a pictureModel on an openai-compatible one` });
      }
    }

    // Every provider's credential is a name in `credentials`, and every model reference (a voice's model, a routing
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
    // The bucket user's key is two names in `credentials` (what the loader already requires of every credential: a name, never a value). A tenant with a
    // bedrock provider keeps every static AWS key out of the head's environment (`doctor`'s `aws-static-key` row), so it reaches the bucket with the instance role.
    if (tenant.mail?.user !== undefined && !credentialRefs.has(MAIL_PASSWORD_REF)) ctx.addIssue({ code: "custom", path: ["mail", "user"], message: `mail.user asks for a password: add "${MAIL_PASSWORD_REF}" to credentials` });
    const filesStorage = tenant.storage?.files;
    if (filesStorage?.connectionString !== undefined && !credentialRefs.has(filesStorage.connectionString)) ctx.addIssue({ code: "custom", path: ["storage", "files", "connectionString"], message: `storage.files.connectionString names "${filesStorage.connectionString}", which is not in credentials` });
    if (filesStorage?.credentials !== undefined) {
      for (const field of ["accessKeyId", "secretAccessKey"]) {
        const name = filesStorage.credentials[field];
        if (!credentialRefs.has(name)) ctx.addIssue({ code: "custom", path: ["storage", "files", "credentials", field], message: `storage.files.credentials.${field} names "${name}", which is not in credentials` });
      }
      if (filesStorage.credentials.accessKeyId === filesStorage.credentials.secretAccessKey) ctx.addIssue({ code: "custom", path: ["storage", "files", "credentials", "secretAccessKey"], message: "storage.files.credentials names one entry for both the access key id and the secret" });
      if (tenant.models.providers.some((provider) => provider.kind === "bedrock")) ctx.addIssue({ code: "custom", path: ["storage", "files", "credentials"], message: "a tenant with a bedrock provider keeps every static AWS key out of the head's environment: leave storage.files.credentials out and give the host the instance role the bucket's policy names" });
    }

    // A bedrock provider's credential is an `aws` secret the secrets broker (which runs with the Settings service) exchanges for the short-lived credentials the head is given; the long key is never rendered into the head's
    // environment (`src/secrets/bedrock-credentials.mjs`). So it has a broker to be exchanged by, and the key is its own: no other provider, and no name the head's AWS clients read as a key.
    for (const [index, provider] of tenant.models.providers.entries()) {
      if (provider.kind !== "bedrock" || provider.credential === undefined) continue;
      const at = ["models", "providers", index, "credential"];
      if (!tenant.features.settings) ctx.addIssue({ code: "custom", path: at, message: `provider "${provider.id}" (bedrock) names a credential, which the secrets broker exchanges for short-lived AWS credentials; the broker runs with features.settings, so turn it on, or leave the credential out and use the host's instance role` });
      if (!BEDROCK_CREDENTIAL_NAME.test(provider.credential) || FORBIDDEN_HEAD_AWS.includes(provider.credential)) ctx.addIssue({ code: "custom", path: at, message: `provider "${provider.id}" (bedrock) names the credential "${provider.credential}"; a bedrock credential is the long AWS key, so it is named BEDROCK_ or CONN_ followed by capitals, digits or _ (never a name the installation, a service or the head's AWS clients read for something else)` });
      const elsewhere = new Set([
        ...tenant.servers.flatMap((server) => [server.auth?.ref, server.auth?.clientIdRef, server.auth?.clientSecretRef, ...Object.values(server.transport?.env ?? {})]),
        ...(tenant.inbox?.senders ?? []).map((sender) => sender.tokenRef),
      ]);
      if (elsewhere.has(provider.credential)) ctx.addIssue({ code: "custom", path: at, message: `provider "${provider.id}" (bedrock) shares the credential "${provider.credential}" with a server or a sender; an AWS key is for Bedrock alone` });
      if (tenant.models.providers.some((other) => other !== provider && credentialOf(other) === provider.credential)) ctx.addIssue({ code: "custom", path: at, message: `provider "${provider.id}" (bedrock) shares the credential "${provider.credential}" with another provider; an AWS key is for Bedrock alone` });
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
    // own search tool the websearch service can call (`NATIVE_SEARCH_KINDS`: an API key, or a plan through the proxy).
    for (const [id, service] of Object.entries(tenant.models.services)) {
      if (service.model !== undefined) checkModelRef(service.model, ["models", "services", id, "model"], `services.${id}.model`);
    }
    if (tenant.models.services.research?.model !== undefined) {
      const researchProvider = providerOfRef(tenant, tenant.models.services.research.model);
      if (researchProvider && !NATIVE_SEARCH_KINDS.includes(researchProvider.kind)) {
        ctx.addIssue({ code: "custom", path: ["models", "services", "research", "model"], message: `services.research needs a model on a provider with a native search tool the service can call (${NATIVE_SEARCH_KINDS.join(", ")}); "${researchProvider.id}" is ${researchProvider.kind}` });
      }
    }
    for (const [index, voice] of tenant.voices.entries()) {
      if (voice.model !== undefined) checkModelRef(voice.model, ["voices", index, "model"], `agent "${voice.id}" model`);
    }
    // What a role (and the member role) may pick is a model a provider lists, like every other reference.
    for (const [index, role] of tenant.roles.entries()) for (const [at, ref] of role.models.entries()) checkModelRef(ref, ["roles", index, "models", at], `role "${role.name}" models`);
    for (const [at, ref] of tenant.access.member.models.entries()) checkModelRef(ref, ["access", "member", "models", at], "member models");
    // A key's grants to a role name a declared role (or the built-in member role).
    const roleNames = new Set(["member", ...tenant.roles.map((role) => role.name)]);
    for (const [index, provider] of tenant.models.providers.entries()) {
      for (const [at, grant] of (provider.grants ?? []).entries()) {
        if (whoKind(grant.who) === "role" && !roleNames.has(roleNameOf(grant.who))) ctx.addIssue({ code: "custom", path: ["models", "providers", index, "grants", at, "who"], message: `provider "${provider.id}" grants to "${grant.who}", but no role is called "${roleNameOf(grant.who)}"` });
      }
    }
    const paletteHues = new Set(Object.keys(tenant.brand.palette));

    if (!paletteHues.has(tenant.brand.mark.hue)) {
      ctx.addIssue({
        code: "custom",
        path: ["brand", "mark", "hue"],
        message: `brand.mark references undefined palette hue "${tenant.brand.mark.hue}"`,
      });
    }

    // What `auth.kind: oidc` needs, enforced at load so an incomplete block fails here naming what is missing, instead of a head that shows no button or an
    // OIDC 500 the first time someone tries to sign in.
    if (tenant.auth.kind === "oidc") {
      const auth = tenant.auth;
      const issue = (path, message) => ctx.addIssue({ code: "custom", path: ["auth", ...path], message });
      if (auth.provider === "generic") {
        if (auth.issuer === undefined) issue(["issuer"], 'provider "generic" needs issuer, the address of the provider (https://idp.example.com/realms/acme)');
        else {
          let url = null;
          try {
            url = new URL(auth.issuer);
          } catch {
            // reported below
          }
          if (url === null || url.protocol !== "https:" || url.search !== "" || url.hash !== "") issue(["issuer"], `"${auth.issuer}" must be an https address without a query or a fragment`);
        }
      } else if (auth.issuer !== undefined) {
        issue(["issuer"], `provider "${auth.provider}" has a fixed issuer: delete issuer (only provider "generic" takes one)`);
      }
      if (auth.provider === "entra") {
        if (auth.tenantId === undefined) issue(["tenantId"], 'provider "entra" needs tenantId, the directory (tenant) id of the Microsoft Entra tenant (a GUID)');
        else if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(auth.tenantId)) issue(["tenantId"], `"${auth.tenantId}" is not a directory (tenant) id: use the GUID shown in the app's overview (a domain makes Entra's discovery document name another issuer than the one asked)`);
      } else if (auth.requiredGroup !== undefined) {
        issue(["requiredGroup"], 'requiredGroup belongs to provider "entra"');
      }
      if (auth.provider !== "entra" && auth.tenantId !== undefined) {
        issue(["tenantId"], 'tenantId belongs to provider "entra"');
      }
      const missing = [...OIDC_CREDENTIAL_REFS, OIDC_SESSION_SECRET_REF].filter((ref) => !credentialRefs.has(ref));
      if (missing.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["credentials"],
          message: `auth.kind "oidc" requires credentials ${[...OIDC_CREDENTIAL_REFS, OIDC_SESSION_SECRET_REF].map((ref) => `"${ref}"`).join(", ")} (missing ${missing.map((ref) => `"${ref}"`).join(", ")}): the client id and secret of the OAuth client made at the provider, and the key the head signs its sign-in session with (\`veractl install\` makes it; \`veractl render\` makes it when the file is missing)`,
        });
      }
      // The owner signs in like everyone else: an address outside the allowed domains is refused at the door (an invite lets in a person of a role, never the owner).
      const ownerDomain = tenant.access.owner.split("@")[1];
      if (!auth.allowedDomains.includes(ownerDomain)) issue(["allowedDomains"], `must include the owner's domain "${ownerDomain}" (access.owner ${tenant.access.owner} could not sign in)`);
    }

    // The picker exchanges the person's own Entra token for a SharePoint one, so it takes that sign-in (which renders token reuse).
    if (tenant.documents?.sharepoint && !(tenant.auth.kind === "oidc" && tenant.auth.provider === "entra")) {
      ctx.addIssue({
        code: "custom",
        path: ["documents", "sharepoint"],
        message: 'documents.sharepoint needs company sign-in with Microsoft Entra ID (auth: { kind: oidc, provider: entra }): the picker acts with the person\'s own Entra sign-in',
      });
    }

    // The browser panel reads each profile's own debugging port, so it means nothing without a browser mount, and a picture is kept
    // only after the escalation service says no person holds the profile. Nothing of delegation is needed.
    if (tenant.features.browserPanel && !(tenant.features.browser && tenant.features.escalation)) {
      ctx.addIssue({
        code: "custom",
        path: ["features", "browserPanel"],
        message: "features.browserPanel requires features.browser and features.escalation: the panel reads the browser mounts' profiles, and a picture is kept only after the escalation service says no person holds the profile",
      });
    }
    // A `subscription` provider renders an endpoint at the subscription proxy: without the container that endpoint answers nothing and
    // every message of its voices fails.
    if (!tenant.features.subscriptionProxy && tenant.models.providers.some((provider) => provider.kind === "subscription")) {
      ctx.addIssue({
        code: "custom",
        path: ["features", "subscriptionProxy"],
        message: "a subscription provider needs features.subscriptionProxy: the provider's endpoint is served by the subscription proxy (docs/operate/subscription-proxy.md)",
      });
    }
    checkHosted(tenant, ctx);
    checkAccess(tenant, ctx);
    checkMemory(tenant, ctx);
    checkHandoffMounts(tenant, ctx);
    checkWorkspaceMounts(tenant, ctx);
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
      if (auth.kind === "oauth" && auth.connect !== undefined) {
        const own = ["authorizationUrl", "tokenUrl", "clientIdRef", "clientSecretRef", "redirectUri", "tokenExchangeMethod"].filter((key) => auth[key] !== undefined);
        if (!tenant.connect) ctx.addIssue({ code: "custom", path: ["servers", index, "auth", "connect"], message: `server "${server.name}" signs in with Vera's app and the tenant names no connect service (\`connect.url\`)` });
        if (own.length > 0) ctx.addIssue({ code: "custom", path: ["servers", index, "auth"], message: `server "${server.name}" signs in with Vera's app, so it takes no client of its own (${own.join(", ")})` });
      }
      // `oauth-user` names the SERVER-side Google client, and both refs are required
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

    // Every translatable field names only languages the tenant supports and holds the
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

    const rootVoice = rootVoiceOf(tenant);
    for (const [index, voice] of tenant.voices.entries()) {
      const { avatar } = voice;
      if (avatar.kind === "character") {
        const refuse = (field, message) => ctx.addIssue({ code: "custom", path: ["voices", index, "avatar", field], message: `agent "${voice.id}" avatar ${message}` });
        const chosen = CHARACTERS.find(({ id }) => id === avatar.character);
        if (!chosen) {
          refuse("character", `names unknown character "${avatar.character}" (allowed: ${(voice === rootVoice ? ROOT_CHARACTER_IDS : CHARACTER_IDS).join(", ")})`);
        } else if (voice === rootVoice && chosen.kind !== "woman") {
          refuse("character", `names "${chosen.id}", a ${chosen.kind}: the first agent takes only a woman (allowed: ${ROOT_CHARACTER_IDS.join(", ")})`);
        }
        if (avatar.color !== undefined && !CHARACTER_COLORS.includes(avatar.color)) {
          refuse("color", `names unknown color "${avatar.color}" (allowed: ${CHARACTER_COLORS.join(", ")})`);
        }
        if (avatar.accessory !== undefined && !CHARACTER_ACCESSORIES.includes(avatar.accessory)) {
          refuse("accessory", `names unknown accessory "${avatar.accessory}" (allowed: ${CHARACTER_ACCESSORIES.join(", ")})`);
        }
      } else if (!paletteHues.has(avatar.hue)) {
        ctx.addIssue({
          code: "custom",
          path: ["voices", index, "avatar", "hue"],
          message: `agent "${voice.id}" avatar references undefined palette hue "${avatar.hue}"`,
        });
      }
      for (const name of voice.servers) {
        if (!serverNames.has(name)) {
          ctx.addIssue({
            code: "custom",
            path: ["voices", index, "servers"],
            message: `agent "${voice.id}" mounts undefined server "${name}"`,
          });
        }
        const mounted = tenant.servers.find((server) => server.name === name);
        const gatingFeature = mounted ? featureOf(mounted) : SERVER_FEATURE[name];
        if (gatingFeature && tenant.features[gatingFeature] === false) {
          ctx.addIssue({
            code: "custom",
            path: ["voices", index, "servers"],
            message: `agent "${voice.id}" mounts server "${name}" whose feature "${gatingFeature}" is off`,
          });
        }
      }
      for (const name of [...Object.keys(voice.deny), ...Object.keys(voice.keep)]) {
        // The code reader is mounted after this check (`mountCodeReader`): a voice may narrow it all the same.
        if (!serverNames.has(name) && !(name === "code-reader" && tenant.features.codeReader)) {
          ctx.addIssue({
            code: "custom",
            path: ["voices", index],
            message: `agent "${voice.id}" names undefined server "${name}" in deny/keep`,
          });
        }
      }
      for (const child of voice.subagents?.childVoices ?? []) {
        const found = tenant.voices.find((v) => v.id === child);
        if (!found) {
          ctx.addIssue({
            code: "custom",
            path: ["voices", index, "subagents", "childVoices"],
            message: `agent "${voice.id}" names undefined child agent "${child}"`,
          });
        } else if (found.owner && found.owner !== voice.owner) {
          ctx.addIssue({
            code: "custom",
            path: ["voices", index, "subagents", "childVoices"],
            message: `agent "${voice.id}" names child agent "${child}", which belongs to ${found.owner}: only an agent of the same person may spawn it`,
          });
        }
      }
      // A voice of one person mounts that person's servers and the installation's own services only. A server of one person on a shared voice stays what it was: the owner's gate (`canUseConnector`) decides who reaches it.
      for (const name of voice.servers) {
        const mounted = tenant.servers.find((server) => server.name === name);
        if (!mounted) continue;
        if (voice.owner && mounted.owner !== voice.owner && serviceGate(mounted) === null) {
          ctx.addIssue({
            code: "custom",
            path: ["voices", index, "servers"],
            message: `agent "${voice.id}" belongs to ${voice.owner} and mounts "${name}", which ${mounted.owner ? `belongs to ${mounted.owner}` : "is shared"}: a personal agent mounts servers owned by the same person or the installation's own services only`,
          });
        }
      }
    }
    // `skillTrees.voices` names voices the tenant has.
    {
      const voiceIds = new Set(tenant.voices.map((v) => v.id));
      for (const [i, voice] of (tenant.skillTrees.voices ?? []).entries()) {
        if (!voiceIds.has(voice)) {
          ctx.addIssue({ code: "custom", path: ["skillTrees", "voices", i], message: `skillTrees.voices names undefined agent "${voice}"` });
        }
      }
    }
    // The skills service needs somewhere to keep the repo, a token for its own MCP
    // server, and voices that exist for its groups and its `skills` mount.
    if (tenant.features.skills) {
      if (!tenant.skills) {
        ctx.addIssue({ code: "custom", path: ["skills"], message: "features.skills requires a `skills` block (the skills are kept in a local git repository)" });
      }
      if (!credentialRefs.has("SKILLS_API_KEY")) {
        ctx.addIssue({ code: "custom", path: ["credentials"], message: 'features.skills requires the credential "SKILLS_API_KEY" (the bearer token of the skills MCP server)' });
      }
    } else if (tenant.skills) {
      ctx.addIssue({ code: "custom", path: ["skills"], message: "a `skills` block is set but features.skills is off" });
    }
    // Both services run once per inbox sender, so each needs at least one sender to post as.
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
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'features.watch requires a server named "watch" (its loopback URL is the port the service binds)' });
      } else if (!loopbackServerPort(watch)) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'server "watch" must be streamable-http on http://127.0.0.1:<port>/mcp, the only address the service binds' });
      } else if (watch.auth.kind !== "header" || watch.auth.ref !== "WATCH_API_KEY" || watch.healthcheck?.tool !== "watch_list") {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'server "watch" must use header auth with ref WATCH_API_KEY and healthcheck tool watch_list, so doctor can prove it with a real call' });
      }
    }
    if (tenant.features.pages) {
      if (!credentialRefs.has("PAGES_API_KEY")) {
        ctx.addIssue({ code: "custom", path: ["credentials"], message: 'features.pages requires the credential "PAGES_API_KEY" (the bearer token of the pages MCP server)' });
      }
      const pages = tenant.servers.find((s) => s.name === "pages");
      if (!pages) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'features.pages requires a server named "pages" (its loopback URL is the port the service binds)' });
      } else if (!loopbackServerPort(pages)) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'server "pages" must be streamable-http on http://127.0.0.1:<port>/mcp, the only address the service binds' });
      } else if (pages.auth.kind !== "header" || pages.auth.ref !== "PAGES_API_KEY" || pages.healthcheck?.tool !== "page_list") {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'server "pages" must use header auth with ref PAGES_API_KEY and healthcheck tool page_list, so doctor can prove it with a real call' });
      }
    }
    if (tenant.features.projects) {
      if (!credentialRefs.has("PROJECTS_API_KEY")) {
        ctx.addIssue({ code: "custom", path: ["credentials"], message: 'features.projects requires the credential "PROJECTS_API_KEY" (the bearer token of the projects service)' });
      }
      const projects = tenant.servers.find((s) => s.name === "projects");
      if (!projects) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'features.projects requires a server named "projects" (its loopback URL is the port the service binds)' });
      } else if (!loopbackServerPort(projects)) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'server "projects" must be streamable-http on http://127.0.0.1:<port>/mcp, the only address the service binds' });
      } else if (projects.auth.kind !== "header" || projects.auth.ref !== "PROJECTS_API_KEY" || projects.healthcheck?.tool !== "list_projects") {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'server "projects" must use header auth with ref PROJECTS_API_KEY and healthcheck tool list_projects, so doctor can prove it with a real call' });
      }
    }
    if (tenant.features.planning) {
      if (!credentialRefs.has("PLANNING_API_KEY")) ctx.addIssue({ code: "custom", path: ["credentials"], message: 'features.planning requires the credential "PLANNING_API_KEY" (the bearer token of the planning service)' });
      if (!tenant.features.escalation) ctx.addIssue({ code: "custom", path: ["features", "planning"], message: "features.planning asks you questions, which reach you through features.escalation" });
      const planning = tenant.servers.find((s) => s.name === "planning");
      if (!planning) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'features.planning requires a server named "planning" (its loopback URL is the port the service binds)' });
      } else if (!loopbackServerPort(planning)) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'server "planning" must be streamable-http on http://127.0.0.1:<port>/mcp, the only address the service binds' });
      } else if (!isPlanningService(planning) || planning.healthcheck?.tool !== "plan_status") {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'server "planning" must use header auth with ref PLANNING_API_KEY and healthcheck tool plan_status, so doctor can prove it with a real call' });
      }
    }
    if (tenant.features.codeReader) {
      if (!credentialRefs.has("CODE_READER_API_KEY")) ctx.addIssue({ code: "custom", path: ["credentials"], message: 'features.codeReader requires the credential "CODE_READER_API_KEY" (the bearer token of the code reader)' });
      if (!tenant.features.settings) ctx.addIssue({ code: "custom", path: ["features", "codeReader"], message: "features.codeReader requires features.settings, which holds the access to GitHub" });
    }
    if (tenant.features.desktop && !tenant.features.workspace) {
      ctx.addIssue({ code: "custom", path: ["features", "desktop"], message: "features.desktop requires features.workspace, whose service opens the desktops" });
    }
    if (tenant.features.codeChecks) {
      if (!tenant.features.codeReader) ctx.addIssue({ code: "custom", path: ["features", "codeChecks"], message: "features.codeChecks requires features.codeReader, which makes the copy a check runs on" });
      if (!tenant.features.workspace) ctx.addIssue({ code: "custom", path: ["features", "codeChecks"], message: "features.codeChecks requires features.workspace, whose sandbox runs a check" });
    }
    // The chat's `code_status` is Vera Code's own server, and optional: with no `code` server entry no voice has the tool.
    const code = tenant.features.code && tenant.servers.find(isCodeService);
    if (code) {
      const port = tenant.code.port ?? DEFAULT_CODE_PORT;
      if (!credentialRefs.has("CODE_API_KEY")) ctx.addIssue({ code: "custom", path: ["credentials"], message: 'the server "code" requires the credential "CODE_API_KEY" (the bearer token of its code_status tool)' });
      if (loopbackServerPort(code) !== port || code.healthcheck?.tool !== "code_status") ctx.addIssue({ code: "custom", path: ["servers"], message: `server "code" must be streamable-http on http://127.0.0.1:${port}/mcp with healthcheck tool code_status, the code service's own address` });
    }
    // The GitHub App is used with Vera Code off too (reading linked repositories), so what it names is checked either way.
    for (const field of ["privateKey", "clientSecret"]) {
      const ref = tenant.code.githubApp?.[field];
      if (ref && !credentialRefs.has(ref)) ctx.addIssue({ code: "custom", path: ["code", "githubApp", field], message: `the GitHub App names the credential "${ref}", which \`credentials\` does not have` });
    }
    // Vera Code: each tracker installation names a token of `credentials`, under an id of its own.
    if (tenant.features.code) {
      const ids = new Set();
      tenant.code.installations.forEach((installation, index) => {
        if (ids.has(installation.id)) ctx.addIssue({ code: "custom", path: ["code", "installations", index, "id"], message: `two installations are both "${installation.id}"` });
        ids.add(installation.id);
        for (const [field, ref] of Object.entries(installation.app)) {
          if (field === "appId") continue;
          if (!credentialRefs.has(ref)) ctx.addIssue({ code: "custom", path: ["code", "installations", index, "app", field], message: `installation "${installation.id}" names the credential "${ref}", which \`credentials\` does not have` });
        }
      });
      const { githubApp } = tenant.code;
      // The same file under either name would hand a run what the service merges with.
      const fileOf = (ref) => JSON.stringify(tenant.credentials[ref] ?? ref);
      const projects = new Set();
      const teams = new Set();
      // The labels the projects of each tracker team are told apart by, null for one with none.
      const labels = new Map();
      tenant.code.projects.forEach((project, index) => {
        const at = (key) => ["code", "projects", index, key];
        if (projects.has(project.id)) ctx.addIssue({ code: "custom", path: at("id"), message: `two projects are both "${project.id}"` });
        projects.add(project.id);
        if (!ids.has(project.installation)) ctx.addIssue({ code: "custom", path: at("installation"), message: `project "${project.id}" names the installation "${project.installation}", which \`code.installations\` does not have` });
        // An issue of GitHub says its repository and no team, so there a repository has one project.
        const kind = tenant.code.installations.find(({ id }) => id === project.installation)?.tracker;
        const github = kind === "github";
        if (kind === "jira" && !project.team) ctx.addIssue({ code: "custom", path: at("team"), message: `project "${project.id}" is in Jira: name its project key in team` });
        const jiraOnly = kind === "jira" ? [] : Object.keys(project.states ?? {}).filter((key) => kind === "github" || key !== "rework");
        if (jiraOnly.length) ctx.addIssue({ code: "custom", path: at("states"), message: `project "${project.id}" sets states.${jiraOnly[0]}, which its tracker does not have` });
        if (github && project.team) ctx.addIssue({ code: "custom", path: at("team"), message: `project "${project.id}" names a team, which GitHub has not: its repositories say which issues are its own` });
        if (github && project.label) ctx.addIssue({ code: "custom", path: at("label"), message: `project "${project.id}" names a label: an issue of GitHub is its repository's project` });
        if (!github && project.readyLabel !== undefined) ctx.addIssue({ code: "custom", path: at("readyLabel"), message: `project "${project.id}" sets readyLabel, which only a GitHub project has` });
        if (github && project.takeReady && !project.readyLabel) ctx.addIssue({ code: "custom", path: at("readyLabel"), message: `project "${project.id}" takes ready issues: name the label that says an issue is ready in readyLabel` });
        if (github && project.readyLabel?.toLowerCase() === "vera") ctx.addIssue({ code: "custom", path: at("readyLabel"), message: `project "${project.id}" names \`vera\` as its ready label: that one delegates an issue already, so choose another` });
        const taken = github ? project.repos.map(({ repo }) => repo.toLowerCase()) : [];
        for (const repo of taken) {
          if (teams.has(`${project.installation}:${repo}`)) ctx.addIssue({ code: "custom", path: at("repos"), message: `two projects of "${project.installation}" work ${repo}: an issue must have one project` });
          teams.add(`${project.installation}:${repo}`);
        }
        if (!github) {
          const team = `${project.installation}/${project.team ?? ""}`;
          const label = project.label?.toLowerCase() ?? null;
          const others = labels.get(team) ?? [];
          const whose = project.team ? `the team "${project.team}"` : "every other team";
          if (others.length && (label === null || others.includes(null))) ctx.addIssue({ code: "custom", path: at("team"), message: `two projects of "${project.installation}" take the cards of ${whose}: a card must have one project, so give each of them a label of its own` });
          else if (label !== null && others.includes(label)) ctx.addIssue({ code: "custom", path: at("label"), message: `two projects of "${project.installation}" take the cards of ${whose} with the label "${project.label}": a card must have one project` });
          labels.set(team, [...others, label]);
        }
        if (project.proofs.ui && !tenant.features.artifacts) ctx.addIssue({ code: "custom", path: at("proofs"), message: `project "${project.id}" asks for screenshots, which are artifacts: turn on features.artifacts` });
        if (githubApp && fileOf(project.credential) === fileOf(githubApp.privateKey)) ctx.addIssue({ code: "custom", path: at("credential"), message: `project "${project.id}" delivers with the credential its runs push with: give the delivery one an identity of its own` });
        if (!credentialRefs.has(project.credential)) ctx.addIssue({ code: "custom", path: at("credential"), message: `project "${project.id}" names the credential "${project.credential}", which \`credentials\` does not have` });
        if (project.pays && !tenant.models.providers.some((provider) => provider.id === project.pays.provider)) ctx.addIssue({ code: "custom", path: at("pays"), message: `project "${project.id}" is paid by the provider "${project.pays.provider}", which \`models.providers\` does not have` });
        // Any run may ask the owner a question, and so may a delivery step: both reach the phone through the escalation service.
        if (!tenant.features.escalation) ctx.addIssue({ code: "custom", path: at("id"), message: `project "${project.id}" has runs that ask you questions, which reach the phone through features.escalation` });
      });
    }
    // The artifacts service. Its own block, like the two above.
    if (tenant.features.artifacts) {
      if (!credentialRefs.has(ARTIFACTS_CREDENTIAL)) {
        ctx.addIssue({ code: "custom", path: ["credentials"], message: `features.artifacts requires the credential "${ARTIFACTS_CREDENTIAL}" (the bearer token of the artifacts service)` });
      }
      const artifacts = tenant.servers.find((s) => s.name === "artifacts");
      if (!artifacts) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'features.artifacts requires a server named "artifacts" (its loopback URL is the port the service binds)' });
      } else if (!loopbackServerPort(artifacts)) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'server "artifacts" must be streamable-http on http://127.0.0.1:<port>/mcp, the only address the service binds' });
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
    // A server whose arguments take a workspace file needs the workspace the bytes are read from.
    for (const [index, server] of tenant.servers.entries()) {
      if (server.fileRefs.length > 0 && !tenant.features.workspace) {
        ctx.addIssue({ code: "custom", path: ["servers", index, "fileRefs"], message: `server "${server.name}" declares fileRefs, which read a file of the workspace: turn on features.workspace` });
      }
    }
    // The workspace service. Its own block, like the ones above.
    if (tenant.features.workspace) {
      if (!credentialRefs.has(WORKSPACE_CREDENTIAL)) {
        ctx.addIssue({ code: "custom", path: ["credentials"], message: `features.workspace requires the credential "${WORKSPACE_CREDENTIAL}" (the bearer token of the workspace MCP server)` });
      }
      const workspace = tenant.servers.find((s) => s.name === "workspace");
      if (!workspace) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'features.workspace requires a server named "workspace" (its loopback URL is the port the service binds)' });
      } else if (!loopbackServerPort(workspace)) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: 'server "workspace" must be streamable-http on http://127.0.0.1:<port>/mcp, the only address the service binds' });
      } else if (workspace.auth.kind !== "header" || workspace.auth.ref !== WORKSPACE_CREDENTIAL || workspace.healthcheck?.tool !== "workspace_list") {
        ctx.addIssue({ code: "custom", path: ["servers"], message: `server "workspace" must use header auth with ref ${WORKSPACE_CREDENTIAL} and healthcheck tool workspace_list, so doctor can prove it with a real call` });
      }
    }
    // The desktop tools are the workspace service's second address: the same port and bearer, on a path of their own, so that a voice mounts them apart from the file tools.
    const desktopServer = tenant.features.desktop && tenant.servers.find(isDesktopService);
    if (desktopServer) {
      const workspace = tenant.servers.find((s) => s.name === "workspace");
      const port = workspace && loopbackServerPort(workspace);
      if (port && (desktopServer.transport.kind !== "streamable-http" || desktopServer.transport.url !== `http://127.0.0.1:${port}/desktop/mcp` || desktopServer.auth.kind !== "header")) {
        ctx.addIssue({ code: "custom", path: ["servers"], message: `server "desktop" must be streamable-http on http://127.0.0.1:${port}/desktop/mcp with header auth: the workspace service answers it` });
      }
    }
    // The request-only services' addresses are held by the activator, which listens on the ports of these servers and keeps 8340 to 8345 for itself and for the services' own backends
    // (`src/install/lazy-services.mjs`): a server on one of those, or two on the same port, cannot be served.
    const lazyPorts = new Map();
    for (const [index, server] of tenant.servers.entries()) {
      if (!["pages", "artifacts", "workspace"].includes(server.name) || !tenant.features[server.name]) continue;
      const port = loopbackServerPort(server);
      if (!port) continue;
      if (RESERVED_PORTS.includes(port)) {
        ctx.addIssue({ code: "custom", path: ["servers", index, "transport", "url"], message: `server "${server.name}" is on port ${port}, which the activator and the request-only services' backends use (${RESERVED_PORTS[0]} to ${RESERVED_PORTS.at(-1)}): choose another port` });
      } else if (lazyPorts.has(port)) {
        ctx.addIssue({ code: "custom", path: ["servers", index, "transport", "url"], message: `servers "${lazyPorts.get(port)}" and "${server.name}" are both on port ${port}: each service needs a port of its own` });
      }
      lazyPorts.set(port, server.name);
    }
    // The Settings service's bearer, the key the head sends it.
    if (tenant.features.settings && !credentialRefs.has(SETTINGS_CREDENTIAL)) {
      ctx.addIssue({ code: "custom", path: ["credentials"], message: `features.settings requires the credential "${SETTINGS_CREDENTIAL}" (the key the head sends the Settings service)` });
    }
    checkRoles(tenant, ctx);
  })
  .superRefine(checkContainerBrowser)
  .superRefine(checkComposeProfile);

/** @typedef {z.infer<typeof TenantSchema>} Tenant */

/**
 * The card proposals of Vera Code's `code_plan` are `plan_propose` of the planning service now, so an installation with Vera
 * Code on that says nothing of `features.planning` has it on where a voice had the `code` server, and keeps them: the server
 * and the credential it needs are added where it declares none, for those voices, and the render makes the key. Nothing is
 * asked of who installs. With no such voice there was nothing to keep (and a server no voice mounts is refused by the sync),
 * without `features.escalation` there is nowhere to ask, and a server of somebody else's named `planning` is left as it is.
 */
function impliedPlanning(tenant) {
  const features = tenant?.features;
  if (features?.code !== true || features.escalation !== true || features.planning !== undefined || !Array.isArray(tenant.servers)) return;
  const declared = tenant.servers.find((server) => server?.name === "planning");
  if (declared && !isPlanningService(declared)) return;
  const proposers = tenant.servers.some(isCodeService) && Array.isArray(tenant.voices) ? tenant.voices.filter((voice) => Array.isArray(voice?.servers) && voice.servers.includes("code")) : [];
  if (!declared && !proposers.length) return;
  features.planning = true;
  tenant.credentials = { [PLANNING_CREDENTIAL]: "planning.token", ...tenant.credentials };
  if (declared) return;
  for (const voice of proposers) voice.servers.push("planning");
  tenant.servers.push({
    name: "planning",
    transport: { kind: "streamable-http", url: `http://127.0.0.1:${DEFAULT_PLANNING_PORT}/mcp` },
    auth: { kind: "header", header: "Authorization", ref: PLANNING_CREDENTIAL, scheme: "Bearer" },
    chatMenu: false,
    timeout: 60000,
    identity: tenant.id,
    healthcheck: { tool: "plan_status", args: {} },
    writeTools: [],
  });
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
  const tenant = parseTenantText(raw, filePath);
  const refusal = teamsRefusalOf(tenant);
  if (refusal) throw new Error(`tenant.yaml: ${filePath}: ${refusal}`);
  return tenant;
}

/**
 * Validates the text of a `tenant.yaml` exactly as `loadTenant` does, without reading a file: what the Settings
 * service runs on a change before it writes anything. `label` names the file in the messages.
 *
 * @param {string} raw - the YAML text.
 * A file naming a formerly retired field (`retired-fields.mjs`) is refused, one message per field, all listed.
 *
 * @param {string} [label] - what to call it in an error (a path).
 * @param {{ retired?: readonly import("./retired-fields.mjs").RetiredField[] }} [options]
 * @returns {Tenant}
 */
export function parseTenantText(raw, label = "tenant.yaml", { retired = RETIRED_FIELDS } = {}) {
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

  dropIgnored(parsed);
  const gone = findRetired(parsed, retired);
  if (gone.length > 0) {
    const issues = gone.map((d) => ({ path: d.path, message: retiredMessage(d.text, d.message) }));
    throw Object.assign(new Error(issues.map((issue) => `tenant.yaml: ${filePath} ${issue.message}`).join("\n")), { issues });
  }

  impliedPlanning(parsed);
  const result = TenantSchema.safeParse(parsed, { error: fieldMessage });
  if (!result.success) {
    const issues = withoutShadowedIssues(result.error.issues);
    const messages = issues.map((issue) => `tenant.yaml: ${filePath} ${issue.path.join(".") || "<root>"}: ${issue.message}`);
    // `issues` is what a caller that shows the problems field by field (the Settings service) reads.
    throw Object.assign(new Error(messages.join("\n")), { issues: issues.map((issue) => ({ path: issue.path, message: issue.message })) });
  }

  const tenant = applyModelDefaults(result.data);
  return mountDesktop(mountCodeReader({ ...tenant, servers: tenant.servers.map(followCatalogReads) }));
}

/** The desktop's tools as the product writes their server entry: the workspace service's second address, on its port and bearer. */
export function desktopServer(tenant) {
  const workspace = tenant.servers.find((server) => server.name === "workspace");
  return ServerSchema.parse({
    name: "desktop",
    transport: { kind: "streamable-http", url: workspace.transport.url.replace(/\/mcp$/, "/desktop/mcp") },
    auth: workspace.auth,
    title: { en: "Desktop", it: "Scrivania" },
    chatMenu: false,
    // Opening one starts a container and reading a spreadsheet takes seconds.
    timeout: 120_000,
    identity: tenant.id,
  });
}

/**
 * With `features.desktop` on, the desktop's tools are mounted without a line of the file saying so, on the voices that have the files workspace
 * (a desktop opens on their files); who of the people gets them is `desktop.use`. A file that declares a server of that name says itself.
 */
function mountDesktop(tenant) {
  if (!tenant.features.desktop || tenant.servers.some((server) => server.name === "desktop")) return tenant;
  const workspaces = new Set(tenant.voices.filter((voice) => voice.servers.includes("workspace")).map((voice) => voice.id));
  if (!workspaces.size) return tenant;
  return {
    ...tenant,
    servers: [...tenant.servers, desktopServer(tenant)],
    voices: tenant.voices.map((voice) => (workspaces.has(voice.id) ? { ...voice, servers: [...voice.servers, "desktop"] } : voice)),
  };
}

/** The code reader's server entry as the product writes it, on the port `codeReader.port` says. */
export function codeReaderServer(tenant) {
  return ServerSchema.parse({
    name: "code-reader",
    transport: { kind: "streamable-http", url: `http://127.0.0.1:${tenant.codeReader.port ?? DEFAULT_CODE_READER_PORT}/mcp` },
    auth: { kind: "header", header: "Authorization", ref: "CODE_READER_API_KEY", scheme: "Bearer" },
    healthcheck: { tool: "repo_tree", args: {} },
    title: { en: "Code", it: "Codice" },
    chatMenu: false,
    // The first question about a large repository waits for its copy.
    timeout: 600_000,
    identity: tenant.id,
  });
}

/**
 * With `features.codeReader` on, the code reader is mounted without a line of the file saying so: its server, on the voices that work with
 * projects (those that mount the projects service, or every voice where none does). A file that declares a server of that name says
 * itself which voices get it.
 */
function mountCodeReader(tenant) {
  if (!tenant.features.codeReader || tenant.servers.some((server) => server.name === "code-reader")) return tenant;
  const projects = new Set(tenant.servers.filter(isProjectsService).map((server) => server.name));
  const working = tenant.voices.filter((voice) => voice.servers.some((name) => projects.has(name)));
  const on = new Set((working.length ? working : tenant.voices).map((voice) => voice.id));
  return {
    ...tenant,
    servers: [...tenant.servers, codeReaderServer(tenant)],
    voices: tenant.voices.map((voice) => (on.has(voice.id) ? { ...voice, servers: [...voice.servers, "code-reader"] } : voice)),
  };
}
