/**
 * TENANT-ONLY. The sentence a paused call is asked with (docs/develop/write-approval-gate.md, "The sentence a call is asked with"):
 * one question, one line under it, the words of the yes and of the line a decided call keeps, and the facts for its details. Code
 * writes all of it from the call alone, so it is on the pause when the pause is published and no model waits for anything. The
 * sentences are data of the connector catalog (`toolApproval.questions`); a call none of them fits is asked with the tool's own
 * name and arguments, in plain words.
 */
import {
  isObject,
  Constants,
  APPROVAL_SHARED_PAGE,
  isUnreadableApproval,
} from 'librechat-data-provider';
import type {
  Agents,
  TToolApprovalQuestion,
  TToolApprovalQuestions,
} from 'librechat-data-provider';
import type { ServerLanguage } from '~/utils/personLanguage';
import { argumentsObject, isCredential, isSecretKey, isSecretValue, MASK } from './args';
import { GROUP_MEMORY_REASON } from './groupMemory';

/** What the browser guard read of a call it asked about (`guard/chat-approval-hook.mjs`, `noteAsk`). */
export interface GuardAsk {
  class?: string;
  host?: string;
  label?: string;
  context?: string;
  amount?: string;
}

/** One request a call makes to a site's REST API. */
export interface SiteRequest {
  method: string;
  url: string;
  /** Made inside a loop, so possibly more than once. */
  repeated?: boolean;
  /** The name or title the request's body is written with. */
  title?: string;
}

export interface QuestionSources {
  questions?: TToolApprovalQuestions;
  language: ServerLanguage;
  guardAsk?: (toolCallId: string) => GuardAsk | undefined;
  /** What tools answered in this chat, newest last: the names behind ids are read from it, never guessed. */
  reads?: () => readonly string[];
  /** A connector's own title, by server name. */
  serverTitle?: (server: string) => string | undefined;
  /** The requests a call that runs code would make, or `null` when the code cannot be read. */
  scriptRequests?: (toolName: string, code: string) => readonly SiteRequest[] | null;
}

const ASK_MAX = 200;
const VALUE_MAX = 80;
const SHORT_MAX = 24;
const FACT_MAX = 300;
const FACTS_MAX = 12;
const LIST_SHOWN = 3;
const READS_SCANNED = 60;
const READ_CHARS_SCANNED = 200_000;

type Lang = ServerLanguage;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F\u2028\u2029]+/g;
/** Invisible marks that reorder or hide text: a name a tool returned may carry them. */
const FORMAT = /[\p{Cf}\p{Co}\p{Cs}]/gu;

/** An invisible mark is written out, never dropped: an address it hides in is not the one it looks like. */
const revealed = (mark: string): string =>
  `\\u${(mark.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`;

const oneLine = (value: string): string =>
  value.replace(CONTROL, ' ').replace(FORMAT, revealed).replace(/\s+/g, ' ').trim();

/** The ellipsis takes the place of the marks the cut falls after, so that nothing reads `.…`. */
const cut = (value: string, max: number): string =>
  value.length > max ? `${value.slice(0, max - 1).replace(/[\s.…,;:]+$/, '')}…` : value;

/** `value` as a sentence: a full stop, unless it already ends with a mark. */
const ended = (value: string): string => {
  const bare = value.replace(/[\s,;:]+$/, '');
  return /[.?!…]["'”’»)\]]?$/.test(bare) ? bare : `${bare}.`;
};

/** Arguments that hold names and places, where a long run of letters is a path or a title. */
const PATH_KEY = /(path|name|file|folder|title|slug|dir)/i;

/**
 * Whether a value is masked from the person. A long run without spaces is a token, except where it is by nature a path or a
 * name, or part by part in an address: a written-out key or a card number is masked anywhere.
 */
function secret(value: string, key = ''): boolean {
  if (/^https?:\/\//i.test(value)) {
    return value.split(/[/?&#=]/).some(isSecretValue);
  }
  return value.includes('/') || PATH_KEY.test(key) ? isCredential(value) : isSecretValue(value);
}

/** A value as words, or `''`: a scalar, never a secret. */
function scalar(value: unknown, key?: string): string {
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (typeof value !== 'string') {
    return '';
  }
  return secret(value, key) ? '' : oneLine(value);
}

/** A structure as JSON with its secrets masked: what a fact says of rows, records and nested arguments. */
function asJson(value: unknown): string {
  return JSON.stringify(value, (key, held) => {
    const masked = isSecretKey(key) || (typeof held === 'string' && secret(held, key));
    return masked ? MASK : held;
  }).replace(FORMAT, revealed);
}

/** The items of a list argument (a mail's recipients), by their address or name. */
function items(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value];
  return list
    .map((item) =>
      isObject(item) ? scalar(item.email ?? item.address ?? item.name, 'name') : scalar(item),
    )
    .filter((item) => item !== '');
}

/** How many of something a text counts: the number before one of `nouns` ("214 messaggi"), when it is more than one. */
function numberBefore(text: string, nouns: string): string {
  const found = new RegExp(`(\\d[\\d.,]*)\\s+(?:${nouns})(?!\\p{L})`, 'iu').exec(text)?.[1] ?? '';
  return found === '1' ? '' : found;
}

/** Whether a value reads as an identifier a person could not tell anything from. */
const readsAsId = (value: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ||
  /^[a-z]{2,8}_[A-Za-z0-9]{6,}$/.test(value) ||
  (value.length >= 16 &&
    !/\s/.test(value) &&
    /\d/.test(value) &&
    /^[A-Za-z0-9_\-=:.@]+$/.test(value));

const ID_KEY = /^(id|key|identifier|sid|uid)$|(Id|_id|ID)$/;
const NAME_KEY = [
  'name',
  'displayName',
  'title',
  'label',
  'summary',
  'fileName',
  'siteDisplayName',
];

/** The names a chat's tool answers give for each id: JSON objects, and the `Name: "x" (ID: y` lines of the Google server. */
function nameIndex(reads: readonly string[]): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  const note = (id: string, name: string) => {
    const known = index.get(id);
    if (known == null) {
      index.set(id, new Set([name]));
    } else {
      known.add(name);
    }
  };
  const walk = (value: unknown, depth: number) => {
    if (depth > 8) {
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item) => walk(item, depth + 1));
      return;
    }
    if (!isObject(value)) {
      return;
    }
    const name = NAME_KEY.map((key) => scalar(value[key])).find((found) => found !== '');
    for (const [key, item] of Object.entries(value)) {
      if (name != null && ID_KEY.test(key) && typeof item === 'string') {
        note(item, name);
      } else if (typeof item === 'object') {
        walk(item, depth + 1);
      }
    }
  };
  for (const read of reads.slice(-READS_SCANNED)) {
    if (read.length > READ_CHARS_SCANNED) {
      continue;
    }
    const at = read.search(/[[{]/);
    if (at >= 0) {
      try {
        walk(JSON.parse(read.slice(at)), 0);
      } catch {
        /* not JSON: the line form below */
      }
    }
    for (const [, commit, name] of read.matchAll(
      /^ {2}([0-9a-f]{8}) [\d-]{10} [\d:]{5} skill\([a-z]+\/([a-z0-9-]+)\)/gm,
    )) {
      note(commit, name);
    }
    for (const [, name, id] of read.matchAll(
      /Name: "([^"\n]{1,200})"[^\n]{0,40}?\(ID: ([A-Za-z0-9_-]{6,})/g,
    )) {
      note(id, oneLine(name));
    }
  }
  return index;
}

/** A tool's name in words: `DeleteIssueLabel` and `delete_issue_label` are "Delete issue label". */
export function toolTitle(tool: string): string {
  const words = tool
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const globs = new Map<string, RegExp>();
const glob = (pattern: string): RegExp => {
  let compiled = globs.get(pattern);
  if (compiled == null) {
    const source = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    compiled = new RegExp(`^${source}$`, 'i');
    globs.set(pattern, compiled);
  }
  return compiled;
};

const READ_METHOD = /^(GET|HEAD|OPTIONS)$/i;
const READ_PATH = /\/(query|search|count|aggregate)\/?$/i;
const VERB_SEGMENT = /^(publish|send|delete|remove|bulk-delete|bulk-remove|create|update|bulk)$/i;

interface Site {
  action: string;
  segment: string;
  id: string;
  title: string;
  /** More than one of the thing: a bulk path, a loop. */
  many: boolean;
  others: number;
}

/** How grave a write is: the sentence names the gravest of a call's. */
const GRAVITY: Record<string, number> = { delete: 4, send: 3, publish: 3, change: 2, create: 1 };

function siteRequest(
  { method: verb, url, repeated, title }: SiteRequest,
  resources: Record<string, unknown>,
): Omit<Site, 'others'> {
  const path = url.split(/[?#]/)[0].replace(/^[a-z]+:\/\/[^/]+/i, '');
  const segments = path.split('/').filter((segment) => segment !== '' && !/^v\d+$/i.test(segment));
  const method = verb.toUpperCase();
  const last = (segments[segments.length - 1] ?? '').toLowerCase();
  let at = -1;
  for (let index = segments.length - 1; index >= 0; index--) {
    const segment = segments[index].toLowerCase();
    if (Object.prototype.hasOwnProperty.call(resources, segment)) {
      at = index;
      break;
    }
  }
  const named =
    at >= 0
      ? segments[at]
      : [...segments]
          .reverse()
          .find((segment) => !VERB_SEGMENT.test(segment) && /^[a-z][a-z-]*$/i.test(segment));
  const id = at >= 0 ? (segments[at + 1] ?? '') : '';
  let action = 'change';
  if (method === 'DELETE' || /(^|-)(delete|remove)(-|$)/.test(last)) {
    action = 'delete';
  } else if (/(^|-)publish$/.test(last)) {
    action = 'publish';
  } else if (/(^|-)send$/.test(last)) {
    action = 'send';
  } else if (method === 'POST' && at >= 0 && at === segments.length - 1) {
    action = 'create';
  }
  const many = repeated === true || segments.some((segment) => /^bulk(-|$)/i.test(segment));
  return {
    action,
    segment: (named ?? last).toLowerCase(),
    id: many || VERB_SEGMENT.test(id) || id.includes('\u0001') ? '' : id,
    title: many ? '' : oneLine(title ?? ''),
    many,
  };
}

/** What a call that makes REST requests does: its gravest request that is no read, else that it only reads. */
function siteOf(
  requests: readonly SiteRequest[] | null,
  resources: Record<string, unknown>,
): Site | undefined {
  if (requests == null) {
    return undefined;
  }
  const writes = requests.filter(({ method, url }) => {
    const path = url.split(/[?#]/)[0];
    return !READ_METHOD.test(method) && !(method.toUpperCase() === 'POST' && READ_PATH.test(path));
  });
  const read = writes.map((request) => siteRequest(request, resources));
  /* A write made again, whichever it is, means the call is not about the one thing the sentence would name. */
  const many = read.some((request) => request.many);
  const [gravest] = read.sort((a, b) => GRAVITY[b.action] - GRAVITY[a.action]);
  if (gravest == null) {
    return { action: 'read', segment: '', id: '', title: '', many: false, others: 0 };
  }
  const named = many ? { id: '', title: '' } : {};
  return { ...gravest, ...named, many, others: writes.length - 1 };
}

/**
 * The name or title of the thing a request's body describes: of the body itself or of its single wrapper, never of something
 * nested in it, whose name is another thing's.
 */
function titleOf(body: unknown): string | undefined {
  let value = body;
  if (typeof body === 'string') {
    try {
      value = JSON.parse(body);
    } catch {
      return undefined;
    }
  }
  if (!isObject(value)) {
    return undefined;
  }
  const inner = Object.values(value);
  const wrapped = inner.length === 1 && isObject(inner[0]) ? inner[0] : undefined;
  for (const held of [value, wrapped]) {
    const title = held?.name ?? held?.title ?? held?.subject;
    if (typeof title === 'string') {
      return title;
    }
  }
  return undefined;
}

/** Everything a slot of one call can be filled from. */
class Call {
  readonly tool: string;
  readonly server: string;
  readonly args: Record<string, unknown>;
  private readonly guard: GuardAsk;
  private readonly sources: QuestionSources;
  private readonly names: () => Map<string, Set<string>>;
  private siteRead?: { site: Site | undefined };

  constructor(
    request: Agents.ToolApprovalRequest,
    sources: QuestionSources,
    names: () => Map<string, Set<string>>,
  ) {
    const at = request.name.indexOf(Constants.mcp_delimiter);
    this.tool = at > 0 ? request.name.slice(0, at) : request.name;
    this.server = at > 0 ? request.name.slice(at + Constants.mcp_delimiter.length) : '';
    const { intent: _intent, ...args } = argumentsObject(request.arguments);
    this.args = args;
    this.guard = sources.guardAsk?.(request.tool_call_id) ?? {};
    this.sources = sources;
    this.names = names;
  }

  get lang(): Lang {
    return this.sources.language;
  }

  /** The connector's title, else its id in words. */
  get serverName(): string {
    if (this.server === '') {
      return '';
    }
    const title = oneLine(this.sources.serverTitle?.(this.server) ?? '');
    const words = this.server.replace(/[_-]+/g, ' ').trim();
    return title || words.charAt(0).toUpperCase() + words.slice(1);
  }

  site(): Site | undefined {
    if (this.siteRead == null) {
      const { method, url, code } = this.args;
      let requests: readonly SiteRequest[] | null = null;
      if (typeof method === 'string' && typeof url === 'string') {
        requests = [{ method, url, title: titleOf(this.args.body) }];
      } else if (typeof code === 'string') {
        requests =
          this.sources.scriptRequests?.(
            `${this.tool}${Constants.mcp_delimiter}${this.server}`,
            code,
          ) ?? null;
      }
      this.siteRead = { site: siteOf(requests, this.sources.questions?.resources ?? {}) };
    }
    return this.siteRead.site;
  }

  private argument(path: string): unknown {
    let value: unknown = this.args;
    for (const key of path.split('.')) {
      if (!isObject(value) || isSecretKey(key)) {
        return undefined;
      }
      value = value[key];
    }
    return value;
  }

  labelOf(key: string): string {
    return this.sources.questions?.labels?.[key]?.[this.lang] ?? toolTitle(key);
  }

  /** The raw value of a source. */
  source(name: string): unknown {
    switch (name) {
      case 'server':
        return this.serverName;
      case 'toolTitle':
        return toolTitle(this.tool);
      case 'subject':
        return this.subject();
      case 'class':
        return this.guard.class;
      case 'host':
        return this.guard.host;
      case 'label':
        return this.guard.label;
      case 'context':
        return this.guard.context;
      case 'amount':
        return this.guard.amount;
      case 'request.action':
        return this.site()?.action;
      case 'request.segment':
        return this.site()?.segment;
      case 'request.id':
        return this.site()?.id;
      case 'request.title':
        return this.site()?.title;
      case 'request.resource': {
        const site = this.site();
        const table = site?.many ? 'resourcesMany' : 'resources';
        return this.sources.questions?.[table]?.[site?.segment ?? '']?.[this.lang];
      }
      default:
        return this.argument(name);
    }
  }

  subject(): string {
    for (const key of ['name', 'title', 'summary', 'label', 'file_name', 'subject', 'path']) {
      const value = scalar(this.args[key], key);
      if (value !== '' && !readsAsId(value)) {
        return key === 'path' ? (value.split(/[\\/]/).filter(Boolean).pop() ?? '') : value;
      }
    }
    return '';
  }

  /** The one name the chat read for an id; a value that reads as a name stays. */
  nameOf(value: string): string {
    const known = this.names().get(value);
    if (known != null && known.size === 1) {
      return [...known][0];
    }
    return readsAsId(value) ? '' : value;
  }

  private money(value: string, currencyPath: string): string {
    const code = scalar(this.argument(currencyPath)).toUpperCase();
    const amount = Number(value);
    if (!/^[A-Z]{3}$/.test(code) || !Number.isInteger(amount)) {
      return '';
    }
    try {
      const format = new Intl.NumberFormat(this.lang === 'it' ? 'it-IT' : 'en-US', {
        style: 'currency',
        currency: code,
      });
      const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
      return format.format(amount / 10 ** digits);
    } catch {
      return '';
    }
  }

  /** A written date and time, said as written: no time zone is converted. */
  private time(value: string): string {
    const match = /^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d))?/.exec(value);
    if (match == null) {
      return '';
    }
    const [, year, month, day, hour, minute] = match;
    const at = new Date(Date.UTC(+year, +month - 1, +day, +(hour ?? 0), +(minute ?? 0)));
    return new Intl.DateTimeFormat(this.lang === 'it' ? 'it-IT' : 'en-GB', {
      day: 'numeric',
      month: 'long',
      ...(hour != null && { hour: '2-digit', minute: '2-digit' }),
      timeZone: 'UTC',
    }).format(at);
  }

  /** One `{a|b:filter}` slot, `''` when it cannot be filled. */
  fill(slot: string): string {
    const [sources, filter = '', argument = ''] = slot.split(':');
    for (const name of sources.split('|')) {
      const raw = this.source(name);
      if (raw == null) {
        continue;
      }
      let value: string;
      if (filter === 'list') {
        const all = items(raw);
        const more = all.length - LIST_SHOWN;
        const rest = this.lang === 'it' ? ` e altri ${more}` : ` and ${more} more`;
        value = all.slice(0, LIST_SHOWN).join(', ') + (more > 0 ? rest : '');
      } else if (filter === 'count') {
        value = Array.isArray(raw) ? String(raw.length) : '';
      } else {
        value = Array.isArray(raw) ? (items(raw)[0] ?? '') : scalar(raw, name);
      }
      if (value === '') {
        continue;
      }
      switch (filter) {
        case 'base':
          value = value.split(/[\\/]/).filter(Boolean).pop() ?? '';
          break;
        case 'folder':
          value = value.split(/[\\/]/).filter(Boolean).slice(0, -1).join('/');
          break;
        case 'number':
          value = numberBefore(value, argument);
          break;
        case 'host':
          value = URL.canParse(value) ? new URL(value).host : '';
          break;
        case 'money':
          value = this.money(value, argument);
          break;
        case 'word':
          value = this.sources.questions?.words?.[value.toLowerCase()]?.[this.lang] ?? '';
          break;
        case 'name':
          value = this.nameOf(value);
          break;
        case 'skill':
          /* A change to a skill is named by its commit: the history the chat read says which skill it was. */
          value = [...(this.names().get(value.slice(0, 8)) ?? [])].join(', ');
          break;
        case 'human':
          value = readsAsId(value) ? '' : value;
          break;
        case 'short':
          value = value.length > SHORT_MAX ? '' : value;
          break;
        case 'time':
          value = this.time(value);
          break;
      }
      if (value !== '') {
        return cut(value, VALUE_MAX);
      }
    }
    return '';
  }

  /** A sentence with its slots filled, or `null` when one of them cannot be. */
  sentence(template: string): string | null {
    let missing = false;
    const text = template.replace(/\{([^{}]+)\}/g, (_, slot: string) => {
      const value = this.fill(slot);
      missing ||= value === '';
      return value;
    });
    /* A value that ends its own sentence (a dialog's question) takes no second stop. */
    return missing ? null : text.replace(/([.?!…])\.(?=\s|$)/g, '$1');
  }

  matches(entry: TToolApprovalQuestion): boolean {
    if (!entry.tool.some((pattern) => glob(pattern).test(this.tool))) {
      return false;
    }
    if (entry.server != null && !glob(entry.server).test(this.server)) {
      return false;
    }
    return Object.entries(entry.when ?? {}).every(([sources, pattern]) => {
      const value = sources
        .split('|')
        .map((name) => this.source(name))
        .find((found) => found != null);
      return new RegExp(pattern, 'i').test(
        Array.isArray(value) ? items(value).join(',') : scalar(value),
      );
    });
  }
}

type Words = Omit<Agents.ApprovalQuestion, 'facts'>;

/** The first catalog entry that fits the call and can be filled whole. */
function fromCatalog(call: Call, entries: readonly TToolApprovalQuestion[]): Words | null {
  for (const entry of entries) {
    if (!call.matches(entry)) {
      continue;
    }
    const words = entry[call.lang];
    const ask = call.sentence(words.ask);
    const yes = call.sentence(words.yes);
    const done = call.sentence(words.done);
    if (ask == null || yes == null || done == null) {
      continue;
    }
    const line = words.line
      .map((each) => call.sentence(each))
      .filter((each): each is string => each != null)
      .join(' ');
    return { ask, yes, done, line };
  }
  return null;
}

const DELETE_VERB = /^(delete|remove|destroy|erase|purge|trash|wipe|truncate|drop)$/i;
const PUBLISH_VERB = /^(publish|deploy|release)$/i;

/** First words of a tool's name that read as an order on a button. */
const ORDER_VERB =
  /^(add|apply|approve|archive|assign|book|cancel|close|create|disable|enable|execute|export|generate|import|install|invite|merge|move|open|pay|post|refund|rename|reset|restart|restore|revoke|run|send|set|share|start|stop|submit|sync|transfer|trigger|unarchive|update|upload|write)$/i;

const PLAIN = {
  it: {
    delete: 'Cancello',
    publish: 'Pubblico',
    something: 'qualcosa',
    on: (server: string) => (server === '' ? '' : ` su ${server}`),
    use: (tool: string, server: string) =>
      server === '' ? `Uso "${tool}"` : `Uso "${tool}" di ${server}`,
    about: (subject: string) => ` su "${subject}"`,
    action: (tool: string) => `Azione "${tool}".`,
    unsure: 'Non so se si può annullare.',
    unknown: 'Non so cosa cambia né se si può annullare.',
    opaque: 'Non so dire cosa fa: chiedilo a Vera prima',
    repeats: 'Lo fa su più elementi.',
    yesDelete: 'Cancella',
    yesPublish: 'Pubblica',
    yes: 'Procedi',
    deleted: 'Cancellato',
    published: 'Pubblicato',
    done: 'Fatto',
    unreadable: (server: string) =>
      `Non riesco a leggere cosa fa questa chiamata${server === '' ? '' : ` a ${server}`}. La faccio lo stesso?`,
    unreadableLine: 'La chiamata è nei Dettagli.',
    yesUnreadable: 'Falla',
    sharedAsk: (subject: string) =>
      subject === ''
        ? 'Scrivo in una pagina di un progetto condiviso?'
        : `Scrivo "${subject}" in un progetto condiviso?`,
    sharedLine: 'Lo leggono tutti quelli con cui il progetto è condiviso.',
    yesWrite: 'Scrivi',
    written: 'Scritto nel progetto condiviso',
    groupAsk: 'Salvo nella memoria comune?',
    groupLine: 'Lo vedono tutti quelli che usano questa installazione.',
    truthy: 'sì',
    falsy: 'no',
    yesSave: 'Salva',
    saved: 'Salvato nella memoria comune',
    withFile: (names: string) => `Con il file ${names}.`,
    unreadFile: (name: string) => `Il file ${name} non si riesce a leggere.`,
    unverifiedFile: (name: string) => `Il file ${name} non è stato controllato.`,
    more: (count: number) => (count === 1 ? "E un'altra modifica." : `E altre ${count} modifiche.`),
    site: 'Sito',
    button: 'Pulsante',
    amount: 'Importo',
  },
  en: {
    delete: 'Delete',
    publish: 'Publish',
    something: 'something',
    on: (server: string) => (server === '' ? '' : ` on ${server}`),
    use: (tool: string, server: string) =>
      server === '' ? `Use "${tool}"` : `Use "${tool}" of ${server}`,
    about: (subject: string) => ` on "${subject}"`,
    action: (tool: string) => `Action "${tool}".`,
    unsure: 'I do not know whether it can be undone.',
    unknown: 'I do not know what it changes or whether it can be undone.',
    opaque: 'I cannot say what this does: ask Vera first',
    repeats: 'It does this to several items.',
    yesDelete: 'Delete',
    yesPublish: 'Publish',
    yes: 'Go ahead',
    deleted: 'Deleted',
    published: 'Published',
    done: 'Done',
    unreadable: (server: string) =>
      `I cannot read what this call${server === '' ? '' : ` to ${server}`} does. Make it anyway?`,
    unreadableLine: 'The call is under Details.',
    yesUnreadable: 'Make it',
    sharedAsk: (subject: string) =>
      subject === ''
        ? 'Write in a page of a shared project?'
        : `Write "${subject}" in a shared project?`,
    sharedLine: 'Everyone the project is shared with reads it.',
    yesWrite: 'Write',
    written: 'Written in the shared project',
    groupAsk: 'Save to the group memory?',
    groupLine: 'Everyone who uses this installation sees it.',
    truthy: 'yes',
    falsy: 'no',
    yesSave: 'Save',
    saved: 'Saved to the group memory',
    withFile: (names: string) => `With the file ${names}.`,
    unreadFile: (name: string) => `The file ${name} cannot be read.`,
    unverifiedFile: (name: string) => `The file ${name} was not checked.`,
    more: (count: number) => (count === 1 ? 'And one more change.' : `And ${count} more changes.`),
    site: 'Site',
    button: 'Button',
    amount: 'Amount',
  },
} as const;

const quoted = (value: string): string => `"${value}"`;

/** A call the catalog has no sentence for, in the tool's own words and arguments. */
function plainWords(call: Call, description: string | undefined): Words {
  const say = PLAIN[call.lang];
  const server = call.serverName;
  const title = toolTitle(call.tool);
  const subject = cut(call.subject(), VALUE_MAX);
  if (isUnreadableApproval(description)) {
    return {
      ask: say.unreadable(server),
      line: say.unreadableLine,
      yes: say.yesUnreadable,
      done: `${say.done}: ${title}`,
    };
  }
  if (description?.includes(APPROVAL_SHARED_PAGE) === true) {
    return { ask: say.sharedAsk(subject), line: '', yes: say.yesWrite, done: say.written };
  }
  if (description?.includes(GROUP_MEMORY_REASON) === true) {
    const content = cut(scalar(call.args.content ?? call.args.text), ASK_MAX);
    const line = content === '' ? '' : quoted(content);
    return { ask: say.groupAsk, line, yes: say.yesSave, done: say.saved };
  }
  const verb = toolTitle(call.tool).split(' ')[0];
  const what = subject === '' ? say.something : quoted(subject);
  const line = `${say.action(title)} ${say.unsure}`;
  if (DELETE_VERB.test(verb)) {
    return {
      ask: `${say.delete} ${what}${say.on(server)}?`,
      line,
      yes: say.yesDelete,
      done: `${say.deleted}: ${what}`,
    };
  }
  if (PUBLISH_VERB.test(verb)) {
    return {
      ask: `${say.publish} ${what}${say.on(server)}?`,
      line,
      yes: say.yesPublish,
      done: `${say.published}: ${what}`,
    };
  }
  const order = ORDER_VERB.test(verb) && title.length <= SHORT_MAX ? title : say.yes;
  /* With no name to say what it acts on, the first readable arguments say it. */
  const given = subject === '' ? readableArguments(call) : '';
  if (subject === '' && given === '' && Object.keys(call.args).length > 0) {
    return {
      ask: say.opaque,
      line: `${say.use(title, server)}.`,
      yes: say.yes,
      done: `${say.done}: ${title}${say.on(server)}`,
    };
  }
  return {
    ask: `${say.use(title, server)}${subject === '' ? '' : say.about(subject)}?`,
    line: given === '' ? say.unknown : `${ended(given)} ${say.unknown}`,
    yes: order,
    done: `${say.done}: ${title}${say.on(server)}`,
  };
}

/** Up to three arguments a person can read, as "Name: value": no id, no secret, no flag. */
function readableArguments(call: Call): string {
  return Object.entries(call.args)
    .map(([key, raw]) => {
      const value = isSecretKey(key) || typeof raw !== 'string' ? '' : scalar(raw, key);
      /* A word of three letters says something; a code like "x7" does not. */
      return !/\p{L}{3}/u.test(value) || readsAsId(value)
        ? ''
        : /* The values are joined by commas: a stop of one's own would stand before the next. */
          `${call.labelOf(key)}: ${cut(value, SHORT_MAX * 2).replace(/[.,;:]+$/, '')}`;
    })
    .filter(Boolean)
    .slice(0, 3)
    .join(', ');
}

/** The facts of a call, for its details: what the guard read, then each argument, secrets masked. */
function factsOf(call: Call): Agents.ApprovalQuestion['facts'] {
  const say = PLAIN[call.lang];
  const facts: Agents.ApprovalQuestion['facts'] = [];
  for (const [name, label] of [
    ['host', say.site],
    ['label', say.button],
    ['amount', say.amount],
  ] as const) {
    const value = scalar(call.source(name));
    if (value !== '') {
      facts.push({ label, value: cut(value, FACT_MAX) });
    }
  }
  for (const [key, raw] of Object.entries(call.args)) {
    /* `uid` is the browser driver's number for an element of the page: it says nothing to anyone. */
    if (key === 'uid' && call.server.startsWith('browser')) {
      continue;
    }
    if (facts.length >= FACTS_MAX) {
      break;
    }
    let value: string;
    if (isSecretKey(key) || (typeof raw === 'string' && secret(raw, key))) {
      value = MASK;
    } else if (typeof raw === 'boolean') {
      value = raw ? say.truthy : say.falsy;
    } else if (Array.isArray(raw) && raw.every((item) => typeof item !== 'object')) {
      value = items(raw).join(', ');
    } else if (typeof raw === 'object' && raw !== null) {
      value = asJson(raw);
    } else {
      value = scalar(raw, key);
    }
    if (value === '') {
      continue;
    }
    if (readsAsId(value)) {
      const name = call.nameOf(value);
      if (name !== '') {
        value = `${name} (${value})`;
      }
    }
    facts.push({
      label: call.labelOf(key),
      /* A structure is whole: what will run is never cut away. */
      value: typeof raw === 'object' ? value : cut(value, FACT_MAX),
    });
  }
  return facts;
}

/** What every question says whatever words it was given: the group that reads it, the files that go with it. */
function withNotes(words: Words, request: Agents.ToolApprovalRequest, call: Call): Words {
  const say = PLAIN[call.lang];
  const notes: string[] = [];
  const others = call.site()?.others ?? 0;
  if (call.site()?.many === true) {
    notes.push(say.repeats);
  }
  if (others > 0) {
    notes.push(say.more(others));
  }
  if (request.description?.includes(APPROVAL_SHARED_PAGE) === true) {
    notes.push(say.sharedLine);
  } else if (request.description?.includes(GROUP_MEMORY_REASON) === true) {
    notes.push(say.groupLine);
  }
  const decimals = new Intl.NumberFormat(call.lang, { maximumFractionDigits: 1 });
  for (const file of request.files ?? []) {
    const name = quoted(cut(oneLine(file.name ?? file.argument), VALUE_MAX));
    if (file.unverified === true) {
      notes.push(say.unverifiedFile(name));
    } else if (file.error != null) {
      notes.push(say.unreadFile(name));
    } else {
      const size =
        file.sizeBytes == null
          ? ''
          : ` (${decimals.format(Math.max(file.sizeBytes, 100_000) / 1_000_000)} MB)`;
      notes.push(say.withFile(`${name}${size}`));
    }
  }
  if (notes.length === 0) {
    return words;
  }
  return { ...words, line: [words.line, ...notes].filter(Boolean).join(' ') };
}

/** The questions of a pause, by tool call id; `undefined` for a pause that asks no approval. */
export function describeQuestions(
  payload: Agents.HumanInterruptPayload,
  sources: QuestionSources,
): Record<string, Agents.ApprovalQuestion> | undefined {
  if (payload.type !== 'tool_approval') {
    return undefined;
  }
  let index: Map<string, Set<string>> | undefined;
  const names = () => (index ??= nameIndex(sources.reads?.() ?? []));
  /** A message to send is asked by its own card, which draws the message itself. */
  const asked = payload.action_requests.filter(
    (request) => !('message' in request && request.message != null),
  );
  return Object.fromEntries(
    asked.map((request) => {
      const call = new Call(request, sources, names);
      const words =
        fromCatalog(call, sources.questions?.templates ?? []) ??
        plainWords(call, request.description);
      const noted = withNotes(words, request, call);
      return [
        request.tool_call_id,
        {
          ask: cut(noted.ask, ASK_MAX),
          line: noted.line,
          yes: noted.yes,
          done: cut(noted.done, ASK_MAX),
          facts: factsOf(call),
        },
      ];
    }),
  );
}
