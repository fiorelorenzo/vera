import type { BackupSchedule, BackupsAnswer } from './useBackups';
import type { ChangeRequest, Localized, Path } from './types';

/** One staged edit: a value at a path, or a prompt/legal file's text. Nothing is sent until the person saves. */
export type StagedImage = { base64: string; dataUrl: string };
export type Staged = {
  edits: Record<string, { path: Path; value: unknown }>;
  /** A prompt or legal page's new text, and the text it had when the page loaded (for the review's diff). */
  files: Record<string, string>;
  originals: Record<string, string>;
  /** A brand image the person chose: validated here, validated again (by its first bytes) by the service. */
  images: Record<string, StagedImage>;
  /** The owner's Backup settings the page holds until the bar saves them: they are not in the tenant file, so they go in a call of their own. */
  backup?: StagedBackup;
  /** A new OAuth client of company sign-in, typed in the Sign-in area and not yet saved. */
  signIn?: StagedSignIn;
  /** The file store's key or connection string as typed, by credential name: sent with the change to the vault and shown nowhere. */
  secrets?: Record<string, string>;
};

/** A key is present only while it was typed; `passed` is the client the last passed test was run with (`signInClient`). */
export type StagedSignIn = { clientId?: string; clientSecret?: string; passed?: string };

/** What the Backup area stages: the folder (`null` goes back to the default one) and the whole schedule. A key is present only while it differs from what the service holds. */
export type StagedBackup = { dir?: string | null; schedule?: BackupSchedule };

export const EMPTY_STAGED: Staged = { edits: {}, files: {}, originals: {}, images: {} };

export const pathKey = (path: Path): string => JSON.stringify(path);

export const valueAt = (config: unknown, path: Path): unknown =>
  path.reduce<unknown>(
    (node, key) => (node !== null && typeof node === 'object' ? (node as any)[key] : undefined),
    config,
  );

/** The staged value if there is one, else what the configuration holds. */
export function currentValue(config: unknown, staged: Staged, path: Path): unknown {
  const edit = staged.edits[pathKey(path)];
  return edit ? edit.value : valueAt(config, path);
}

/** Stages `value` at `path`; staging what the configuration already holds takes the edit away again. */
export function stage(staged: Staged, config: unknown, path: Path, value: unknown): Staged {
  const key = pathKey(path);
  const edits = { ...staged.edits };
  if (JSON.stringify(valueAt(config, path)) === JSON.stringify(value)) {
    delete edits[key];
  } else {
    edits[key] = { path, value };
  }
  return { ...staged, edits };
}

export function stageFile(
  staged: Staged,
  original: string | undefined,
  path: string,
  text: string,
): Staged {
  const files = { ...staged.files };
  const originals = { ...staged.originals, [path]: original ?? '' };
  if (original === text) {
    delete files[path];
  } else {
    files[path] = text;
  }
  return { ...staged, files, originals };
}

export const stageImage = (staged: Staged, path: string, image: StagedImage): Staged => ({
  ...staged,
  images: { ...staged.images, [path]: image },
});

/** Takes a chosen image back out, when the voice no longer points at it: an image nothing uses is never sent. */
export const unstageImage = (staged: Staged, path: string): Staged => {
  const images = { ...staged.images };
  delete images[path];
  return { ...staged, images };
};

/** Stages the value typed for a credential; emptying it takes it away again. */
export function stageSecret(staged: Staged, ref: string, value: string): Staged {
  const secrets = { ...staged.secrets };
  if (value.trim() === '') delete secrets[ref];
  else secrets[ref] = value;
  const { secrets: _gone, ...rest } = staged;
  return Object.keys(secrets).length > 0 ? { ...rest, secrets } : rest;
}

/** A key and its secret are one change. */
export const stagedCount = (staged: Staged): number =>
  (staged.secrets ? 1 : 0) +
  Object.keys(staged.edits).length +
  Object.keys(staged.files).length +
  Object.keys(staged.images).length;

/** The new client id and secret waiting in the bar. */
export const stagedClient = (staged: Staged): number =>
  (staged.signIn?.clientId === undefined ? 0 : 1) +
  (staged.signIn?.clientSecret === undefined ? 0 : 1);

/** The typed client as one value, to tell whether what a test passed with is still what is in the bar. */
export const signInClient = (signIn: StagedSignIn | undefined): string =>
  JSON.stringify([signIn?.clientId ?? null, signIn?.clientSecret ?? null]);

/** A new client waits and no test passed with exactly it: the service would refuse the save. */
export const signInUntested = (staged: Staged): boolean =>
  stagedClient(staged) > 0 && staged.signIn?.passed !== signInClient(staged.signIn);

/** Stages (or, with `undefined`, takes away) the typed client id or secret. */
export function stageSignIn(staged: Staged, next: StagedSignIn): Staged {
  const merged: StagedSignIn = { ...staged.signIn, ...next };
  if (!merged.clientId) delete merged.clientId;
  if (!merged.clientSecret) delete merged.clientSecret;
  const { signIn: _gone, ...rest } = staged;
  return merged.clientId === undefined && merged.clientSecret === undefined
    ? rest
    : { ...rest, signIn: merged };
}

/**
 * What the bar counts: the tenant file's changes, a new sign-in client and the owner's Backup settings. The gates that refuse a dialog while something waits use
 * `stagedCount` alone, because only the tenant file's edits address list items by position.
 */
export const barCount = (staged: Staged): number =>
  stagedCount(staged) + stagedClient(staged) + Object.keys(staged.backup ?? {}).length;

/** The folder the service holds as the person types it: empty when it is the default one. */
export const backupDirText = (data: Pick<BackupsAnswer, 'dir' | 'defaultDir'>): string =>
  data.dir === data.defaultDir ? '' : data.dir;

/** Stages the Backup area's folder and schedule; staging what the service already holds takes the edit away again. */
export function stageBackup(
  staged: Staged,
  data: Pick<BackupsAnswer, 'dir' | 'defaultDir' | 'schedule'>,
  next: StagedBackup,
): Staged {
  const merged: StagedBackup = { ...staged.backup, ...next };
  if (merged.dir !== undefined && (merged.dir ?? '') === backupDirText(data)) delete merged.dir;
  if (
    merged.schedule !== undefined &&
    JSON.stringify(merged.schedule) === JSON.stringify(data.schedule)
  ) {
    delete merged.schedule;
  }
  const { backup: _gone, ...rest } = staged;
  return Object.keys(merged).length > 0 ? { ...rest, backup: merged } : rest;
}

/** The request the service takes: `set` operations and files, with the revision the page loaded. */
export function buildRequest(staged: Staged, revision: string, note?: string): ChangeRequest {
  const typed: Array<[string, string | undefined]> = [
    ...Object.entries(staged.secrets ?? {}),
    ['OIDC_CLIENT_ID', staged.signIn?.clientId],
    ['OIDC_CLIENT_SECRET', staged.signIn?.clientSecret],
  ];
  const credentials = typed.flatMap(([ref, value]) =>
    value === undefined ? [] : [{ ref, action: 'set' as const, value }],
  );
  return {
    // A value staged as `undefined` is a setting taken away again (a default agent cleared), which the service writes as `unset`.
    ops: Object.values(staged.edits).map(({ path, value }) =>
      value === undefined ? { op: 'unset' as const, path } : { op: 'set' as const, path, value },
    ),
    ...(credentials.length > 0 ? { credentials } : {}),
    files: [
      ...Object.entries(staged.files).map(([path, content]) => ({ path, content })),
      ...Object.entries(staged.images).map(([path, image]) => ({ path, base64: image.base64 })),
    ],
    expectedRevision: revision,
    ...(note?.trim() ? { note: note.trim() } : {}),
  };
}

/** A label or help text in the person's language, falling back to English. */
export function pick(text: Localized | undefined, lang: string): string {
  const own = lang.startsWith('it') ? text?.it : text?.en;
  return own ?? text?.en ?? text?.it ?? '';
}

/** `voices[0].label` style, for a line that has no label of its own. */
export const pathText = (path: Path): string =>
  path
    .map((key, i) => (typeof key === 'number' ? `[${key}]` : `${i > 0 ? '.' : ''}${key}`))
    .join('');

/** A multiline text as a list of non-empty lines, and back (the schema's lists of names). */
export const toLines = (value: unknown): string => (Array.isArray(value) ? value.join('\n') : '');
export const fromLines = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

// ---- the review's diff -------------------------------------------------------------------------------------------

export type DiffLine = { type: 'same' | 'add' | 'del'; text: string };

/** A line diff of two texts (longest common subsequence), for the review of a prompt or a legal page. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split('\n');
  const b = after.split('\n');
  const table: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i][j] =
        a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i] });
      i += 1;
      j += 1;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      out.push({ type: 'del', text: a[i] });
      i += 1;
    } else {
      out.push({ type: 'add', text: b[j] });
      j += 1;
    }
  }
  a.slice(i).forEach((text) => out.push({ type: 'del', text }));
  b.slice(j).forEach((text) => out.push({ type: 'add', text }));
  return out;
}

/** A value as one short line for the review (a list as its items, a map as its JSON). */
export function showValue(value: unknown): string {
  if (value === undefined) return '-';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

// ---- palette contrast (the rule `src/render/brand/contrast.mjs` enforces: ink on its surface, 4.5:1) ---------

export const MIN_CONTRAST = 4.5;
/**
 * The accent the head draws with now, as `#rrggbb`: the page's own `--accent-primary` (a space-separated rgb triple the build writes
 * from the tenant's accent, or the stock one when the tenant set none). `null` where the page has no such value.
 */
export function accentInUse(root: Element = document.documentElement): string | null {
  const triple = getComputedStyle(root)
    .getPropertyValue('--accent-primary')
    .trim()
    .split(/[\s,]+/);
  if (triple.length !== 3) return null;
  const channels = triple.map(Number);
  if (channels.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return `#${channels.map((n) => n.toString(16).padStart(2, '0')).join('')}`;
}

export const isHex = (value: unknown): value is string =>
  typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value);

function luminance(hex: string): number {
  const channel = (offset: number) => {
    const v = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** WCAG contrast ratio of two #rrggbb colours, or `null` when either is not one. */
export function contrast(a: unknown, b: unknown): number | null {
  if (!isHex(a) || !isHex(b)) return null;
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Palette entries whose ink on its surface is under the minimum, after the staged edits: `{ name, theme, ratio }`. */
export function paletteProblems(config: unknown, staged: Staged) {
  const palette = (currentValue(config, staged, ['brand', 'palette']) ?? {}) as Record<
    string,
    unknown
  >;
  const out: Array<{ name: string; theme: 'light' | 'dark'; ratio: number | null }> = [];
  for (const name of Object.keys(palette)) {
    for (const theme of ['light', 'dark'] as const) {
      const base: Path =
        theme === 'dark' ? ['brand', 'palette', name, 'dark'] : ['brand', 'palette', name];
      const ratio = contrast(
        currentValue(config, staged, [...base, 'fg']),
        currentValue(config, staged, [...base, 'bg']),
      );
      if (ratio === null || ratio < MIN_CONTRAST) out.push({ name, theme, ratio });
    }
  }
  return out;
}

// ---- the eager budget (the arithmetic `src/shared/tool-cost.mjs` `estimateSet` does) ---------------------------

export type ToolCost = { name: string; key: string; cost: number };
export type ToolCatalog = { servers: Record<string, ToolCost[]>; own: Record<string, number> };

/**
 * A voice's eager total: its up-front tools' measured costs, plus `tool_search` when anything it mounts waits behind it and
 * `subagent` when it can hand work on. `unmeasured` lists up-front keys with no figure, which the sync refuses to price.
 */
export function eagerBudget(
  voice: Record<string, any>,
  catalog: ToolCatalog,
  eager: string[] = voice.eager ?? [],
) {
  const costs = new Map(
    Object.values(catalog.servers)
      .flat()
      .map((t) => [t.key, t.cost]),
  );
  let total = 0;
  const unmeasured: string[] = [];
  for (const key of eager) {
    const cost = costs.get(key);
    if (cost === undefined) unmeasured.push(key);
    else total += cost;
  }
  const mounted = (voice.servers ?? []).flatMap((server: string) => catalog.servers[server] ?? []);
  if (mounted.some((t: ToolCost) => !eager.includes(t.key))) total += catalog.own.tool_search ?? 0;
  if (voice.subagents) total += catalog.own.subagent ?? 0;
  return { total, unmeasured, costs };
}
