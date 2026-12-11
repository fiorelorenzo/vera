import type { ChangeRequest } from '~/components/TenantSettings/types';

/**
 * The one change the personal editor sends. The actions that ask first are the connector's `approval.ask` list, addressed by the connector's
 * index in the configuration the page read (`GET /connections` keeps `config.servers` index aligned). The voices that use it (LOR-839) are
 * `mounts.<name>`, which the service turns into the voices' own lists: the request never names a voice's place, a role or an owner.
 * A part left `null` is not changed.
 */
export function buildEditRequest(
  index: number,
  name: string,
  ask: readonly string[] | null,
  voices: readonly string[] | null,
  revision: string,
): ChangeRequest {
  const ops: ChangeRequest['ops'] = [];
  if (ask !== null)
    ops.push({ op: 'set', path: ['servers', index, 'approval', 'ask'], value: [...ask] });
  if (voices !== null) ops.push({ op: 'set', path: ['mounts', name], value: [...voices] });
  return { ops, expectedRevision: revision };
}

/** Whether two lists name the same items, whatever the order they were ticked in. */
export const sameActions = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((name) => b.includes(name));
