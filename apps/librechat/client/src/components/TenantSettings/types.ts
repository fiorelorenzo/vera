import type { ToolChange } from './connectors/ChangedTools';
import type { ConnectorToolUse } from './connectors/ToolUse';
import type { BrowsersAnswer } from './useBrowsers';

/** What the Settings service answers (`docs/develop/servers/settings.md`); the head draws it and decides nothing. */
export type Path = Array<string | number>;
export type Localized = { en?: string; it?: string };

export type FieldMeta = {
  label: Localized;
  help?: Localized;
  group: string;
  restart: string;
  editable?: boolean;
  capability?: string | null;
};

export type SchemaNode = {
  type?: string;
  enum?: string[];
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  /** The one node that describes every entry of a map keyed by a name the person chooses. */
  additionalProperties?: SchemaNode | boolean;
  /** The value the service uses when none is set. */
  default?: unknown;
  anyOf?: SchemaNode[];
  'x-vera'?: FieldMeta;
};

export type CredentialRow = {
  ref: string;
  set: boolean;
  updatedAt: string | null;
  source: 'vault' | 'file' | null;
  editable: boolean;
  reason: string | null;
  usedBy: string[];
  /** A file the installation keeps in another folder (a `{ path }` entry): set when it exists, never changed from the head. */
  shared?: boolean;
  /** The OAuth client of company sign-in: changed from the Sign-in area, where the owner tests it first. */
  signIn?: boolean;
  /** The installation's own, which the service does not let Vera Code be pointed at. */
  installation?: boolean;
};

export type JobStep = { label: string; status: string };
export type Job = {
  id: string;
  status: 'queued' | 'running' | 'done' | 'failed' | 'needs-rebuild';
  message: string;
  summary?: string;
  restart?: string;
  steps?: JobStep[];
  /** A change of how people sign in, checked after it was applied: `reverted` when the earlier values were put back. */
  guard?: { reverted: boolean; code?: string; reason?: string };
  /** The change turns desktops on, whose image is downloaded the first time. */
  desktopOn?: boolean;
};

/** The last test call the service made for a provider (`modelTests` of the state, by provider id). */
export type ModelTestRecord = {
  at: string;
  ok: boolean;
  code?: string;
  latencyMs?: number;
  models?: number;
};

/** What uses a model in the tenant file (the catalog's `uses`): a voice, one of the routing entries, or one of the internal services. */
export type ModelCatalogUse =
  | { kind: 'voice'; id: string; label: string }
  | {
      kind: 'routing';
      name: 'chat' | 'memoryAgent' | 'browserAgent' | 'readingAgent' | 'desktopAgent' | 'schedules';
    }
  | {
      kind: 'service';
      id:
        | 'skills'
        | 'research'
        | 'titles'
        | 'quickPrompts'
        | 'summaries'
        | 'writing'
        | 'secondRead'
        | 'initiative';
    };

/** One place a picture can be made (`src/providers/picture-routes.mjs`); `credential` is the key it spends, none for a plan. */
export type PictureRoute = {
  kind: string;
  providerId: string;
  label: string;
  model: string;
  credential?: string;
  /** US dollars a square picture costs by quality; not `listed` where the model has no published price and one is assumed. */
  price: { listed: boolean; usd: { low: number; medium: number; high: number } };
  /** The day the prices were read. */
  pricedOn: string;
};

/**
 * One job that calls a model, as the Settings service lists it (`modelJobs` of the state, `src/providers/model-jobs.mjs`, which says what each
 * field means). One entry is one row of the jobs table. `path` is where the file names its model; `fallback` is what runs while it names none,
 * null when no listed model can do the job.
 */
export type ModelJob = {
  /** `voice:<voice id>`, a service id (`titles`, `research`, ...), or `memory`. */
  id: string;
  kind: string;
  /** The table's caption: `answer`, `behind` or `alone`. */
  group: string;
  /** Locale keys: the name (a voice is named by itself), the line of help, a line under the picker, what stops with no account. */
  name?: string;
  help: string;
  note?: string;
  stops?: string;
  path: Path;
  voice?: string;
  chosen?: string;
  fallback: string | null;
  /** A delegated voice's model when a person talks to it and the file names none; `fallback` is what delegated work runs on. */
  direct?: string | null;
  /** The job whose chosen model this one takes while it has none, or `conversation`. */
  follows?: string;
  /** `person`: the person whose chat it is pays, whatever the provider. */
  pays?: 'person';
  /** The service whose given plan accounts pay. */
  holder?: 'memory';
  /** The provider kinds whose models it may be given; every kind when absent. */
  kinds?: string[];
  /** For a job an agent runs: where the file names its effort, and the models that have such a setting. */
  effort?: { path: Path; chosen?: string; models: string[] };
  /** The feature that is off and leaves the job with nothing to do. */
  inactive?: string;
};

/** Who holds a model in their list under "Who may pick what": a role by name, or everyone else. */
export type ModelCatalogGiven = { kind: 'role'; name: string } | { kind: 'member' };

export type ModelCatalogModel = {
  id: string;
  label: string;
  /** In the provider's `models` of the tenant file: the only models ever offered to anyone. */
  enabled: boolean;
  /** `unlisted`: enabled but the provider never listed it; `unknown`: no successful read yet. */
  upstream: 'listed' | 'gone' | 'unlisted' | 'unknown';
  new: boolean;
  hidden: boolean;
  /** Enabled, but the provider that listed it no longer does. */
  retired: boolean;
  goneAt?: string;
  uses: ModelCatalogUse[];
  givenTo: ModelCatalogGiven[];
};

export type ModelCatalogCounts = {
  enabled: number;
  new: number;
  available: number;
  hidden: number;
  retired: number;
};

export type ModelCatalogProvider = {
  id: string;
  label: string;
  kind: string;
  /** False for a provider with no list to read from here (or a subscription with the proxy off). */
  listable: boolean;
  /** The last read attempt, as an ISO moment. */
  checkedAt: string | null;
  /** `null`: never read; `false`: the last read failed (see `code`). */
  ok: boolean | null;
  code?: string;
  counts: ModelCatalogCounts;
  /** Enabled first (the tenant's order), then new, then available, then hidden. */
  models: ModelCatalogModel[];
};

export type ModelCatalogRetired = {
  provider: string;
  id: string;
  ref: string;
  label: string;
  goneAt: string;
  uses: ModelCatalogUse[];
};

/** `modelCatalog` of the state, and the `catalog` of a refresh or a catalog action (`docs/develop/servers/settings.md`). */
export type ModelCatalog = {
  providers: ModelCatalogProvider[];
  /** The enabled models the provider stopped listing: the warning list. */
  retired: ModelCatalogRetired[];
};

export type ModelCatalogAction = 'hide' | 'show' | 'seen';

/** The last check of a connector the service kept (`connectorChecks` of the state, by server name); a connector never checked has none. */
export type ConnectorCheckRecord = {
  at: string;
  ok: boolean;
  tools?: number;
  asks?: number;
  code?: string;
  reason?: string;
  call?: { ok: boolean; count?: number };
};

/** A connector one person added for themselves, as an administrator sees it: its name and its owner, and `mine` when it is the reader's own. */
export type PersonalConnector = { name: string; owner: string; mine?: boolean };

export type SettingsState = {
  revision: string;
  /** With desktops on: why none opens, and what is open or kept now. */
  desktop?: {
    problem: 'none' | 'download' | 'room' | 'host' | null;
    open: number;
    drafts: number;
  } | null;
  config: Record<string, any>;
  credentials: CredentialRow[];
  /** Every model each provider lists and what was done with it; absent from a service that predates the catalog. */
  modelCatalog?: ModelCatalog;
  /** Every job that calls a model and what Vera picks when the file names none; absent from a service that predates it. */
  modelJobs?: ModelJob[];
  /** Where a voice that makes pictures would make one, in the order the head tries them. */
  pictureRoutes?: PictureRoute[];
  /** The last test of each provider that still exists; a provider never tested has no entry. */
  modelTests?: Record<string, ModelTestRecord>;
  /** The last check of each connector that still exists; absent from a service that predates it. */
  connectorChecks?: Record<string, ConnectorCheckRecord>;
  /** The outside servers that did not answer the last sync; absent from a service that predates it. */
  outages?: Record<string, { since: string; refused?: boolean }>;
  /** The connectors whose maker renamed or added tools since somebody last looked; absent from a service that predates it. */
  toolWatch?: Record<string, ToolChange>;
  /** The record of what connector tools say of themselves cannot be read, so apps outside get none of them. */
  toolDigestsUnreadable?: boolean;
  /** How many tools of each connector Vera's own checks use, and why they skip the rest; absent from a service that predates it. */
  toolUse?: Record<string, ConnectorToolUse>;
  jobs: Job[];
  capabilities: string[];
  /** On the person's own page: the kinds of their own account they hold no permission for, and who gives it. */
  cannotConnect?: string[];
  permissionFrom?: string | null;
  /** On the person's own page: a kind's permission is theirs, so their own connector takes a key with no `credentials.write`. */
  ownKeys?: boolean;
  /** The connectors people added for themselves, by name and owner only; their entries in `config.servers` are stubs flagged `personal`. Administrators only. */
  personal?: PersonalConnector[];
  /** The servers that are the installation's own services or a person's browser: not connectors a role picks. */
  ownServices?: string[];
  /** The connectors with a tool that sends; absent from a service that predates it. */
  sendConnectors?: string[];
};

/**
 * What `GET /connections` answers (the person's own page): the settings state as the wizards read it, narrowed to what this person
 * may see (no voice and no role: the service mounts the connectors a person adds), and what the page draws.
 */
export type ConnectionsState = SettingsState & {
  /** The names of the person's own connectors, in configuration order. */
  mine: string[];
  /** The installation's shared connectors the person signs in to with their own account, and may reach. */
  signIns: string[];
  /** The voices the person may use: a connector of theirs is given to some of these. `client` is a voice that works for a client. */
  voices?: Array<{ id: string; label?: unknown; client: boolean }>;
  /** For each connector of theirs, the ids of those voices that use it. */
  mounts?: Record<string, string[]>;
  /** What the person may add: the list of supported connectors, any address, a browser, a repository (which offers the Repositories tab). */
  may: { supported: boolean; custom: boolean; browser: boolean; repositories: boolean };
  /** The person's own browser profiles only. */
  browsers: BrowsersAnswer;
};

export type HistoryEntry = {
  id: string;
  at: string;
  subject: string;
  /** What the change says in each language, worked out by the service from the fields it changed; `null` when it kept none. */
  words?: { en: string | null; it: string | null };
  details: string;
  kind: string;
  author: { name: string; email: string };
  fields: string[];
  restart: string | null;
  undone: boolean;
};

export type AuditEntry = {
  seq: number;
  at: string;
  actor: { email: string | null } | null;
  action: string;
  target: string | null;
  outcome: string;
};

export type ChangeRequest = {
  ops: Array<{ op: 'set' | 'unset' | 'append'; path: Path; value?: unknown }>;
  files?: Array<{ path: string; content?: string; base64?: string }>;
  credentials?: Array<{ ref: string; action: 'set' | 'remove'; value?: string }>;
  expectedRevision?: string;
  note?: string;
};

export type ChangeResult = {
  unchanged: boolean;
  revision: string;
  job?: Job;
  /** The broadest restart class of what changed (`RESTART_CLASSES` in `src/tenant/tenant-fields.mjs`). */
  restart?: string;
  summary?: Array<{ path: string; label: Localized | null; before?: string; after?: string }>;
};
