/**
 * Data by reference (docs/develop/decisions.md): a surface says where in its data model a tool result, an artifact, a file or a held call's
 * arguments go, and the head resolves each for the signed-in person. A reference that person cannot read resolves to nothing. Pure.
 */
import { SURFACE_LIMITS } from './catalog';
import { absolutePointer, isBinding, isObject, pointerSegments, writePointer } from './data';

export type SurfaceRefKind = 'call' | 'artifact' | 'file' | 'workspace' | 'drive' | 'heldCall';

const REF_KINDS: readonly SurfaceRefKind[] = [
  'call',
  'artifact',
  'file',
  'workspace',
  'drive',
  'heldCall',
];
/** A workspace path is longer than an id. */
const MAX_PATH = 500;
/** A Drive file id and a server's name. */
const NAME = /^[A-Za-z0-9_.-]{1,200}$/;

export interface SurfaceRef {
  /** The data model pointer the value is written to. */
  target: string;
  kind: SurfaceRefKind;
  /** A tool call id, an artifact slug, a file id or a path of the person's workspace. */
  id: string;
  /** A pointer into a tool result or a held call's arguments; the whole of it when absent. */
  path?: string;
  /** For a Drive file: the name of the person's Google server it is read through. */
  account?: string;
}

export interface SurfaceResolveRequest {
  conversationId: string;
  refs: SurfaceRef[];
}

export interface SurfaceResolveResponse {
  /** The value of each target that resolved; a target that is not here resolved to nothing. */
  values: Record<string, unknown>;
}

function readRef(target: string, value: unknown): SurfaceRef | null {
  if (!isObject(value) || !pointerSegments(target)?.length) {
    return null;
  }
  const kinds = REF_KINDS.filter((kind) => value[kind] !== undefined);
  const [kind] = kinds;
  const id = value[kind];
  const cap = kind === 'workspace' ? MAX_PATH : SURFACE_LIMITS.id;
  if (kinds.length !== 1 || typeof id !== 'string' || id === '' || id.length > cap) {
    return null;
  }
  const extra = kind === 'drive' ? 'account' : 'path';
  if (Object.keys(value).some((key) => key !== kind && key !== extra)) {
    return null;
  }
  if (kind === 'drive') {
    const account = value.account;
    return typeof account === 'string' && NAME.test(account) && NAME.test(id)
      ? { target, kind, id, account }
      : null;
  }
  const path = value.path;
  if (path === undefined) {
    return { target, kind, id };
  }
  if (typeof path !== 'string' || pointerSegments(path) == null) {
    return null;
  }
  return kind === 'call' || kind === 'heldCall' ? { target, kind, id, path } : null;
}

/** The references of a `{"/target": {"call": id, "path": "/x"}}` map, or null when any of them is not one. */
export function readRefs(value: unknown): SurfaceRef[] | null {
  if (!isObject(value)) {
    return null;
  }
  const entries = Object.entries(value);
  if (entries.length > SURFACE_LIMITS.refs) {
    return null;
  }
  const refs = entries.map(([target, ref]) => readRef(target, ref));
  return refs.every((ref) => ref != null) ? (refs as SurfaceRef[]) : null;
}

/** The data model with the resolved values written in. */
export function withResolved(
  data: unknown,
  refs: readonly SurfaceRef[],
  values: Readonly<Record<string, unknown>>,
): unknown {
  return refs.reduce(
    (held, ref) =>
      Object.prototype.hasOwnProperty.call(values, ref.target)
        ? writePointer(held, ref.target, values[ref.target])
        : held,
    data,
  );
}

/** The reference a binding reads from, when the property is bound to a place one fills; undefined for anything written. */
export function referenceOf(
  value: unknown,
  scope: string,
  refs: readonly SurfaceRef[],
): SurfaceRef | undefined {
  if (!isBinding(value)) {
    return undefined;
  }
  const pointer = absolutePointer(value['@path'], scope);
  return refs.find((ref) => pointer === ref.target || pointer.startsWith(`${ref.target}/`));
}

/** The tool call a binding reads from, when the property is bound to a place a reference fills; undefined for anything written. */
export function referencedCall(
  value: unknown,
  scope: string,
  refs: readonly SurfaceRef[],
): string | undefined {
  const ref = referenceOf(value, scope, refs);
  return ref?.kind === 'call' ? ref.id : undefined;
}
