/** The data model of a surface: JSON pointers, `{"@path"}` bindings and the lists a template expands. Pure. */
import { SURFACE_LIMITS } from './catalog';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export const isObject = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

/** Keys that would reach an object's prototype: never read, never written. */
export function isSafeKey(key: string): boolean {
  return key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

export function hasKey(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/** The segments of a JSON pointer (`""` and `"/"` are the root), or null when it is not one. */
export function pointerSegments(pointer: string): string[] | null {
  if (pointer === '' || pointer === '/') {
    return [];
  }
  if (!pointer.startsWith('/')) {
    return null;
  }
  const segments = pointer
    .slice(1)
    .split('/')
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
  return segments.every(isSafeKey) ? segments : null;
}

export function escapeSegment(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

export function readPointer(data: unknown, pointer: string): unknown {
  const segments = pointerSegments(pointer);
  if (segments == null) {
    return undefined;
  }
  let current = data;
  for (const segment of segments) {
    if (current == null || typeof current !== 'object' || !hasKey(current, segment)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** A copy of `data` with `value` at `pointer`; a null value removes the key. An unreachable pointer changes nothing. */
export function writePointer(data: unknown, pointer: string, value: unknown): unknown {
  const segments = pointerSegments(pointer);
  if (segments == null || segments.length > SURFACE_LIMITS.dataDepth) {
    return data;
  }
  const write = (current: unknown, index: number): unknown => {
    if (index === segments.length) {
      return value;
    }
    const segment = segments[index];
    if (Array.isArray(current)) {
      const at = Number(segment);
      if (!Number.isInteger(at) || at < 0 || at > current.length) {
        return current;
      }
      const next = [...current];
      if (index === segments.length - 1 && value === null) {
        next.splice(at, 1);
      } else {
        next[at] = write(current[at], index + 1);
      }
      return next;
    }
    const next: Record<string, unknown> = isObject(current) ? { ...current } : {};
    if (index === segments.length - 1 && value === null) {
      delete next[segment];
    } else {
      next[segment] = write(next[segment], index + 1);
    }
    return next;
  };
  return write(data, 0);
}

export const isBinding = (value: unknown): value is { '@path': string } =>
  isObject(value) && typeof value['@path'] === 'string';

/** The absolute pointer of a binding: a relative path is read inside the template item (`scope`) it sits in. */
export function absolutePointer(path: string, scope: string): string {
  if (path.startsWith('/')) {
    return path;
  }
  return path === '' ? scope : `${scope}/${path}`;
}

/** The value of a dynamic property: a literal as it is, a binding read from the data model. */
export function resolveValue(value: unknown, data: unknown, scope = ''): unknown {
  return isBinding(value) ? readPointer(data, absolutePointer(value['@path'], scope)) : value;
}

/** Every binding inside a value replaced by what it points at (an action's context). */
export function resolveDeep(value: unknown, data: unknown, scope = '', depth = 0): unknown {
  if (depth > SURFACE_LIMITS.dataDepth) {
    return undefined;
  }
  if (isBinding(value)) {
    return readPointer(data, absolutePointer(value['@path'], scope));
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveDeep(item, data, scope, depth + 1));
  }
  if (!isObject(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => isSafeKey(key))
      .map(([key, item]) => [key, resolveDeep(item, data, scope, depth + 1)]),
  );
}

/** A value as words: strings and finite numbers, nothing else, cut at the longest string a surface draws. */
export function displayText(value: unknown): string {
  if (typeof value === 'string') {
    return value.length > SURFACE_LIMITS.text
      ? `${value.slice(0, SURFACE_LIMITS.text)}\u2026`
      : value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return typeof value === 'boolean' ? String(value) : '';
}

export function resolveText(value: unknown, data: unknown, scope = ''): string {
  return displayText(resolveValue(value, data, scope));
}

export function resolveList(value: unknown, data: unknown, scope = ''): string[] {
  const resolved = resolveValue(value, data, scope);
  if (Array.isArray(resolved)) {
    return resolved.filter((item): item is string => typeof item === 'string');
  }
  return typeof resolved === 'string' && resolved !== '' ? [resolved] : [];
}

export interface ChildRef {
  id: string;
  /** The template item the child is drawn for, `''` outside one. */
  scope: string;
  key: string;
}

/** The children a `ChildList` names: the fixed ids, or the template once per item of the list it points at. */
export function childRefs(children: unknown, data: unknown, scope = ''): ChildRef[] {
  if (Array.isArray(children)) {
    return children.map((id, index) => ({ id: String(id), scope, key: `${String(id)}:${index}` }));
  }
  if (!isObject(children) || typeof children.componentId !== 'string') {
    return [];
  }
  const id = children.componentId;
  const base = absolutePointer(String(children.path ?? ''), scope);
  const list = readPointer(data, base);
  if (list == null || typeof list !== 'object') {
    return [];
  }
  const prefix = base === '/' ? '' : base;
  return Object.keys(list)
    .filter(isSafeKey)
    .slice(0, SURFACE_LIMITS.items)
    .map((item) => {
      const itemScope = `${prefix}/${escapeSegment(item)}`;
      return { id, scope: itemScope, key: `${id}:${itemScope}` };
    });
}
