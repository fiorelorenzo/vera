/** The Code area's reading of the `code` block: the file as it would be after the staged edits, and how its values are written. */
import { pathKey, stage, valueAt } from '../ops';
import type { Staged } from '../ops';
import type { CredentialRow, ModelCatalogProvider, Path } from '../types';

export type Delivery = 'auto' | 'ask' | 'never';

export type Verify = {
  check?: unknown;
  status?: unknown;
  version?: boolean;
  withinMin?: unknown;
  onFail?: 'revert-pr' | 'notify';
};

export type CodeProject = {
  id: string;
  installation: string;
  team?: string;
  label?: string;
  repos: { repo: string; branch?: string }[];
  credential: string;
  checks?: string[];
  proofs?: { ui?: 'screenshots' };
  delivery?: {
    merge?: Delivery;
    preview?: { trigger?: string; mode?: Delivery; verify?: Verify };
    production?: { trigger?: string; mode?: Delivery; verify?: Verify };
  };
  nestedContainers?: boolean;
  language?: string;
  chrome?: boolean;
  runners?: string[];
  atOnce?: unknown;
  memoryMb?: unknown;
  rounds?: unknown;
  states?: { rework?: string; ready?: string };
  takeReady?: boolean;
  readyLabel?: string;
};

export type CodeInstallation = {
  id: string;
  tracker: 'linear' | 'github' | 'jira';
  site?: string;
  app: Record<string, string | number>;
  delegators?: { email?: string; login?: string; accountId?: string; person?: string }[];
};

export type MachineLimit = { name: string; atOnce?: unknown };

export type CodeConfig = {
  limits?: { atOnce?: unknown; machines?: MachineLimit[] };
  installations?: CodeInstallation[];
  projects?: CodeProject[];
  agent?: {
    models?: { roles?: { default?: string; smol?: string; advisor?: string } };
    advisor?: { enabled?: boolean };
    limits?: { maxCostUsd?: unknown; wallClockMin?: unknown };
  };
  githubApp?: {
    appId?: number | string;
    privateKey: string;
    slug?: string;
    clientId?: string;
    clientSecret?: string;
  };
  image?: string;
};

const PROJECTS: Path = ['code', 'projects'];

function setIn(node: unknown, path: Path, value: unknown): unknown {
  if (path.length === 0) {
    return value;
  }
  const [key, ...rest] = path;
  const copy: any = Array.isArray(node) ? [...node] : { ...(node as object | undefined) };
  const next = setIn(copy[key], rest, value);
  if (next === undefined) {
    delete copy[key];
  } else {
    copy[key] = next;
  }
  return copy;
}

/** The `code` block with every staged edit of it applied. */
export function draftOf(config: unknown, staged: Staged): CodeConfig {
  const code = (config as { code?: CodeConfig }).code ?? {};
  return Object.values(staged.edits)
    .filter(({ path }) => path[0] === 'code')
    .reduce<CodeConfig>(
      (out, { path, value }) => setIn(out, path.slice(1), value) as CodeConfig,
      code,
    );
}

/** Stages one value of the block. While a project is being added the whole list is one edit, so a value of it goes inside that edit. */
export function stageCode(staged: Staged, config: unknown, path: Path, value: unknown): Staged {
  const list = staged.edits[pathKey(PROJECTS)];
  if (list && path[0] === 'code' && path[1] === 'projects' && path.length > 2) {
    return stage(staged, config, PROJECTS, setIn(list.value, path.slice(2), value));
  }
  return stage(staged, config, path, value);
}

/** Takes a whole block away: what was staged inside it goes with it, so nothing writes it back without what it needs. */
export function unsetCode(staged: Staged, config: unknown, path: Path): Staged {
  const edits = Object.fromEntries(
    Object.entries(staged.edits).filter(
      ([, edit]) => !path.every((part, i) => edit.path[i] === part),
    ),
  );
  return stageCode({ ...staged, edits }, config, path, undefined);
}

/**
 * Stages a check's address. A removal staged while the field was empty goes first, so the rest of the check the file holds comes back
 * with the address, and the file's own address typed again is no change.
 */
export function stageCheck(staged: Staged, config: unknown, block: Path, address: unknown): Staged {
  if (address === undefined) {
    return unsetCode(staged, config, block);
  }
  let next = staged;
  const removal = staged.edits[pathKey(block)];
  if (removal && removal.value === undefined) {
    const { [pathKey(block)]: _gone, ...edits } = staged.edits;
    next = { ...staged, edits };
  }
  const held = valueAt(config, block);
  const gone = block.slice(1).reduce<any>((node, key) => node?.[key], draftOf(config, next));
  if (held !== undefined && gone === undefined) {
    /* While a project is added the removal is inside the staged list. */
    next = stageCode(next, config, block, held);
  }
  return stageCode(next, config, [...block, 'check'], address);
}

/** Adds a project: the list is staged whole, taking in what was already staged of it. */
export function addProject(staged: Staged, config: unknown, project: CodeProject): Staged {
  const projects = [...(draftOf(config, staged).projects ?? []), project];
  const edits = Object.fromEntries(
    Object.entries(staged.edits).filter(
      ([, { path }]) => !(path[0] === 'code' && path[1] === 'projects'),
    ),
  );
  return stage({ ...staged, edits }, config, PROJECTS, projects);
}

/** A project's id from the name a person gave it, not one another project has. */
export function idFor(name: string, taken: string[]): string {
  const base =
    name
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'project';
  let id = base;
  for (let n = 2; taken.includes(id); n += 1) {
    id = `${base}-${n}`;
  }
  return id;
}

/** The protocol a run calls a provider by, by the provider's kind or its plan's service; a provider with none here a run cannot call. */
const PROTOCOLS: Partial<Record<string, 'anthropic' | 'openai'>> = {
  anthropic: 'anthropic',
  claude: 'anthropic',
  openai: 'openai',
  codex: 'openai',
};

/**
 * The models a run can be given, each as a run writes it, `<protocol>/<model id>` (`docs/develop/servers/code.md`, "What a run is given").
 * One model that both a plan and a key serve is one choice. `configured` is `models.providers` of the file, which says a plan's service.
 */
export function runModels(
  catalog: ModelCatalogProvider[],
  configured: { id: string; service?: string }[],
): { value: string; label: string }[] {
  const models = new Map<string, string>();
  for (const provider of catalog) {
    const kind =
      provider.kind === 'subscription'
        ? configured.find(({ id }) => id === provider.id)?.service
        : provider.kind;
    const protocol = PROTOCOLS[kind ?? ''];
    if (!protocol) {
      continue;
    }
    for (const model of provider.models) {
      const value = `${protocol}/${model.id}`;
      if (model.enabled && !models.has(value)) {
        models.set(value, model.label);
      }
    }
  }
  return [...models].map(([value, label]) => ({ value, label }));
}

/** How long a model is to think, which a run's model may end with (`anthropic/claude-sonnet-5:high`). */
const EFFORT = /:(off|auto|minimal|low|medium|high|xhigh|max)$/;

/** A role's choices with the saved one among them: under its model's name when it is one of them, its effort kept. */
export function roleChoices(
  models: { value: string; label: string }[],
  saved: string | undefined,
  empty: string,
): { value: string; label: string }[] {
  const base = saved?.replace(EFFORT, '');
  const known = models.some(({ value }) => value === base);
  return [
    { value: '', label: empty },
    ...models.map(({ value, label }) => ({
      value: saved && value === base ? saved : value,
      label,
    })),
    ...(saved && !known ? [{ value: saved, label: saved }] : []),
  ];
}

/** The keys the service would accept as a project's token: not the installation's own, nor the one the runs push with. */
export function tokenRefs(credentials: CredentialRow[], code: CodeConfig): string[] {
  return credentials
    .filter(
      (row) =>
        !row.installation &&
        row.ref !== code.githubApp?.privateKey &&
        row.ref !== code.githubApp?.clientSecret,
    )
    .map((row) => row.ref);
}

export const nameOf = (id: string): string =>
  id
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');

/**
 * What a passed card does with production, as `delivery.mjs` runs it: the merge comes first, so one that asks is the question before
 * production, and one left to the person ends the delivery there.
 */
export function publishing(project: CodeProject): 'itself' | 'after_merge' | 'asks' | 'never' {
  const { merge = 'auto', production } = project.delivery ?? {};
  const mode = production?.mode ?? 'ask';
  if (merge === 'never' || mode === 'never' || (production?.trigger ?? 'none') === 'none') {
    return 'never';
  }
  if (mode === 'ask') {
    return 'asks';
  }
  return merge === 'ask' ? 'after_merge' : 'itself';
}

export type TriggerKind = 'none' | 'workflow' | 'branch' | 'tag';

export function parseTrigger(trigger: string | undefined): { kind: TriggerKind; name: string } {
  const [kind, ...name] = (trigger ?? 'none').split(':');
  return { kind: kind as TriggerKind, name: name.join(':') };
}

/**
 * What was typed as a length of time, in minutes: "90", "90 minutes", "2 hours", "2 ore". What is not one is kept as typed, so the
 * service refuses it and it stays on screen.
 */
export function minutesOf(text: string): number | string | undefined {
  if (text.trim() === '') {
    return undefined;
  }
  const match = /^\s*(-?\d+(?:[.,]\d+)?)\s*(h|hours?|or[ae]|m|min|minutes?|minut[oi])?\s*$/i.exec(
    text,
  );
  if (!match) {
    return text;
  }
  const amount = Number(match[1].replace(',', '.'));
  return /^(h|o)/i.test(match[2] ?? '') ? amount * 60 : amount;
}

/** The machine an entry is of: names are compared as the service compares them. */
export const sameMachine = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The machines' numbers with one changed; no number takes the machine out, and none left takes the list away. */
export function withMachineLimit(
  list: MachineLimit[] = [],
  name: string,
  atOnce: unknown,
): MachineLimit[] | undefined {
  const at = list.findIndex((entry) => sameMachine(entry.name, name));
  let next: MachineLimit[];
  if (atOnce === undefined) {
    next = list.filter((entry) => !sameMachine(entry.name, name));
  } else if (at < 0) {
    next = [...list, { name, atOnce }];
  } else {
    next = list.map((entry, i) => (i === at ? { ...entry, atOnce } : entry));
  }
  return next.length > 0 ? next : undefined;
}

/**
 * How many cards a machine's memory holds at once, by the most any project says a card needs: `{ fits, needs }`, or null where no
 * project says or the machine has not said its memory, so memory limits nothing.
 */
export function memoryFits(
  memoryMb: number | null | undefined,
  projects: CodeProject[] = [],
): { fits: number; needs: number } | null {
  const needs = Math.max(
    0,
    ...projects.map(({ memoryMb: need }) => (typeof need === 'number' ? need : 0)),
  );
  return memoryMb && needs ? { fits: Math.floor(memoryMb / needs), needs } : null;
}

export function amountOf(text: string): number | string | undefined {
  if (text.trim() === '') {
    return undefined;
  }
  const amount = Number(text.trim().replace(',', '.'));
  return Number.isFinite(amount) ? amount : text;
}

export const aboveZero = (value: unknown): boolean =>
  value === undefined || (typeof value === 'number' && value > 0);

/** A whole number within its bounds, or nothing said; anything else the service refuses. */
export const wholeIn =
  (least: number, most = Number.MAX_SAFE_INTEGER) =>
  (value: unknown): boolean =>
    value === undefined ||
    (typeof value === 'number' && Number.isInteger(value) && value >= least && value <= most);

/** An http(s) address with no user or password in it; whether it is public is the service's to say. */
export function webAddress(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  try {
    const url = new URL(String(value));
    return /^https?:$/.test(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}
