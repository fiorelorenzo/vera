/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The voices' faces").
 *
 * A Save that changes a face: shown from the press, written into what the page holds once the head accepts it, taken back when
 * it refuses. A Save can take seconds to answer, and reading the config again takes seconds more. The Settings areas need no
 * help while it runs: the choice stays in the bar, and `LeaveGuard` keeps the person on the page.
 */
import { getDefaultStore } from 'jotai';
import { QueryKeys } from 'librechat-data-provider';
import type { TStartupConfig } from 'librechat-data-provider';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type { ChangeRequest, Path, SettingsState } from '../types';
import type { PendingFace } from '~/components/Face/pending';
import type { VeraData } from '~/data-provider/Vera';
import { pendingFacesAtom, withPendingFace } from '~/components/Face/pending';
import { ROOT_LOOK } from '~/components/Face/look';
import { FACE_STYLES } from '~/components/Face/ids';
import { VERA_KEY } from '~/data-provider/Vera';
import { rootIndex } from './face';
import { EMPTY_STAGED } from '../ops';

type Config = SettingsState['config'];

/** `node` with `value` at `path` (`undefined` takes the key away), copying only what leads there. */
function withValueAt(node: unknown, [key, ...rest]: Path, value: unknown): unknown {
  /* An array is indexed by the path's numbers like an object by its keys. */
  const copy = (Array.isArray(node) ? [...node] : { ...(node as object) }) as Record<
    string | number,
    unknown
  >;
  if (rest.length > 0) {
    copy[key] = withValueAt(copy[key], rest, value);
  } else if (value === undefined) {
    delete copy[key];
  } else {
    copy[key] = value;
  }
  return copy;
}

/** The tenant file's configuration with `edits` made. */
const withEdits = (config: Config, edits: PendingFace['edits']): Config =>
  edits.reduce<Config>((next, { path, value }) => withValueAt(next, path, value) as Config, config);

/** What `ops` change of the faces, or `undefined` when they change none. */
function pendingFaceOf(config: Config, ops: ChangeRequest['ops']): PendingFace | undefined {
  const edits = ops
    .filter(
      ({ path }) =>
        (path[0] === 'voices' && path[2] === 'avatar') ||
        (path[0] === 'brand' && path[1] === 'faceStyle'),
    )
    .map((op) => ({ path: op.path, value: op.op === 'set' ? op.value : undefined }));
  if (edits.length === 0) {
    return undefined;
  }
  const pending: PendingFace = { edits, looks: {} };
  const after = withEdits(config, edits);
  const root = rootIndex(after, EMPTY_STAGED);
  for (const { path } of edits) {
    if (path[0] === 'brand') {
      pending.style = after.brand?.faceStyle ?? FACE_STYLES[0];
      continue;
    }
    const index = path[1] as number;
    const { id, avatar } = after.voices[index];
    const { kind, ...look } = avatar ?? {};
    pending.looks[id] = kind === 'character' ? look : undefined;
    if (index === root) {
      pending.first = id;
    }
  }
  return pending;
}

/** Writes what the head accepted into what the page holds, so nothing draws the old face while it is all read again. */
async function keep(client: QueryClient, stateKey: QueryKey, pending: PendingFace): Promise<void> {
  const config: QueryKey = [QueryKeys.startupConfig];
  /* An answer asked before the head accepted would put the old face back. */
  await Promise.all([config, stateKey].map((key) => client.cancelQueries(key)));
  client.setQueriesData<TStartupConfig>(
    config,
    (data) => data?.face && { ...data, face: withPendingFace(data.face, pending) },
  );
  client.setQueryData<SettingsState>(
    stateKey,
    (data) => data && { ...data, config: withEdits(data.config, pending.edits) },
  );
  const { first } = pending;
  if (first === undefined) {
    return;
  }
  /* Only with a read to follow: cancelling a first one with none would leave its page loading. */
  await client.cancelQueries(VERA_KEY);
  client.setQueryData<VeraData>(VERA_KEY, (data) =>
    data?.look?.starting
      ? { ...data, look: { ...data.look, starting: pending.looks[first] ?? ROOT_LOOK } }
      : data,
  );
  void client.invalidateQueries(VERA_KEY);
}

/** Sends a change with `send`, the faces it holds drawn from now until it is answered. */
export async function showingFace<T>(
  client: QueryClient,
  stateKey: QueryKey,
  ops: ChangeRequest['ops'],
  send: () => Promise<T>,
): Promise<T> {
  const config = client.getQueryData<SettingsState>(stateKey)?.config;
  const pending = config && pendingFaceOf(config, ops);
  if (!pending) {
    return send();
  }
  const store = getDefaultStore();
  store.set(pendingFacesAtom, (held) => [...held, pending]);
  try {
    const answer = await send();
    await keep(client, stateKey, pending);
    return answer;
  } finally {
    store.set(pendingFacesAtom, (held) => held.filter((one) => one !== pending));
  }
}
