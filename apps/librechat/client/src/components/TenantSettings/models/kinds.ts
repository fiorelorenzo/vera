/**
 * What each provider kind needs, copied from `packages/core/model-providers.mjs` (`PROVIDER_KINDS`, `KIND_SPEC`,
 * `PROVIDER_ID_PATTERN`, `RESERVED_ENDPOINT_NAMES`, `ANTHROPIC_IDENTITY_KINDS`, `rendersBuiltInAnthropic`). The service re-checks every rule; the head repeats them
 * only so the person is told in words before pressing anything, and a kind that cannot be added is never offered as if it could.
 */

export type ProviderKind =
  | 'anthropic'
  | 'openai'
  | 'google'
  | 'bedrock'
  | 'vertex'
  | 'openai-compatible'
  | 'subscription'
  | 'omp-gateway';

type Spec = {
  /** LibreChat's built-in endpoint the kind renders, or `null` for a custom endpoint named by the provider's id. */
  endpoint: string | null;
  /** The credential name a provider of the kind uses when it names none; `null` for a kind with none. */
  credential: string | null;
  /** `openai-compatible` names its own credential, so it always has a key. */
  needsCredential?: boolean;
  /** `subscription` names the plan it spends (`service`); either plan is a custom endpoint named by the provider's id. */
  needsService?: boolean;
  baseURL: 'required' | 'refused';
  region: 'required' | 'refused';
};

export const KIND_SPEC: Record<ProviderKind, Spec> = {
  anthropic: {
    endpoint: 'anthropic',
    credential: 'ANTHROPIC_API_KEY',
    baseURL: 'refused',
    region: 'refused',
  },
  openai: {
    endpoint: 'openAI',
    credential: 'OPENAI_API_KEY',
    baseURL: 'refused',
    region: 'refused',
  },
  google: { endpoint: 'google', credential: 'GOOGLE_KEY', baseURL: 'refused', region: 'refused' },
  bedrock: { endpoint: 'bedrock', credential: null, baseURL: 'refused', region: 'required' },
  vertex: {
    endpoint: 'anthropic',
    credential: 'GOOGLE_SERVICE_KEY_FILE',
    baseURL: 'refused',
    region: 'required',
  },
  'openai-compatible': {
    endpoint: null,
    credential: null,
    needsCredential: true,
    baseURL: 'required',
    region: 'refused',
  },
  subscription: {
    endpoint: null,
    credential: null,
    needsService: true,
    baseURL: 'refused',
    region: 'refused',
  },
  'omp-gateway': {
    endpoint: 'anthropic',
    credential: 'OMP_GATEWAY_TOKEN',
    baseURL: 'refused',
    region: 'refused',
  },
};

/**
 * The plans a `subscription` provider can spend (`SUBSCRIPTION_SERVICES` of the host): the service's own names, as the proxy calls them.
 * Both plans are custom endpoints named by the provider's id (a Claude plan speaks Anthropic Messages to the proxy), so a Claude plan can sit beside an Anthropic key.
 */
export type Service = 'claude' | 'codex';
export const SERVICES: readonly Service[] = ['claude', 'codex'];
export const isService = (value: unknown): value is Service =>
  typeof value === 'string' && (SERVICES as readonly string[]).includes(value);

/**
 * The internal services that run with no person at the keyboard (`SERVICE_IDS` of the host), each with a model of its own at
 * `models.services.<id>.model` (`models/services.ts` holds the rules).
 */
export const SERVICE_IDS = [
  'translation',
  'skills',
  'research',
  'titles',
  'quickPrompts',
  'cards',
] as const;
export type ServiceId = (typeof SERVICE_IDS)[number];

/** The kinds a person may add from the page, in the order they are offered. `omp-gateway` is the operator's. */
export const ADDABLE_KINDS: readonly ProviderKind[] = [
  'anthropic',
  'openai',
  'google',
  'bedrock',
  'vertex',
  'openai-compatible',
  'subscription',
];

/** What the add dialog's first step offers: a `subscription` kind is two cards, one per plan. */
export type KindOption = { kind: ProviderKind; service?: Service };
export const KIND_OPTIONS: readonly KindOption[] = ADDABLE_KINDS.flatMap((kind): KindOption[] =>
  kind === 'subscription' ? SERVICES.map((service) => ({ kind, service })) : [{ kind }],
);

/** The kinds nobody adds or removes the identity of from the page: listed, with their models and label editable. */
export const MANAGED_KINDS: readonly ProviderKind[] = ['omp-gateway'];

/** Kinds that render LibreChat's one built-in `anthropic` endpoint: at most one provider of them exists. A Claude plan is not one of them. */
export const ANTHROPIC_IDENTITY_KINDS: readonly ProviderKind[] = [
  'anthropic',
  'vertex',
  'omp-gateway',
];

/** Whether a provider renders LibreChat's one built-in `anthropic` endpoint: the three kinds above. */
export const rendersBuiltInAnthropic = (provider: { kind?: unknown }): boolean =>
  (ANTHROPIC_IDENTITY_KINDS as readonly unknown[]).includes(provider.kind);

/** A provider id: the left side of every model reference. */
export const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]*$/;

/** Endpoint names LibreChat keeps for its own: a custom (`openai-compatible`) provider cannot take one as its id. */
export const RESERVED_ENDPOINT_NAMES: readonly string[] = [
  'agents',
  'anthropic',
  'assistants',
  'azureassistants',
  'azureopenai',
  'bedrock',
  'custom',
  'google',
  'openai',
];

/** The kinds the service can reach with a tiny completion from here; the rest answer `not_testable`. */
export const TESTABLE_KINDS: readonly ProviderKind[] = [
  'anthropic',
  'openai',
  'google',
  'openai-compatible',
];

export const isKind = (value: unknown): value is ProviderKind =>
  typeof value === 'string' && Object.hasOwn(KIND_SPEC, value);

export const hasKey = (kind: ProviderKind): boolean =>
  KIND_SPEC[kind].credential !== null || KIND_SPEC[kind].needsCredential === true;

export const needsAddress = (kind: ProviderKind): boolean => KIND_SPEC[kind].baseURL === 'required';
export const needsRegion = (kind: ProviderKind): boolean => KIND_SPEC[kind].region === 'required';

/** Whether a provider of this kind exists on the one endpoint LibreChat has for it, so a second one would be refused. */
export const isSingleton = (kind: ProviderKind): boolean => KIND_SPEC[kind].endpoint !== null;
