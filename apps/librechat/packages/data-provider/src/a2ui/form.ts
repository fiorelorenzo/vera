/**
 * What a person fills in on a surface: the inputs of its drawn tree (templates expanded) and their values. The head reads them when a
 * button is pressed and the server reads the same list to check what came back, so a key or a value the surface never offered is
 * dropped. Pure.
 */
import { SURFACE_INPUTS, SURFACE_LIMITS } from './catalog';
import { walkSurface } from './validate';
import type { SurfaceState, SurfaceComponent } from './validate';
import {
  absolutePointer,
  childRefs,
  displayText,
  hasKey,
  isBinding,
  resolveList,
  resolveText,
  resolveValue,
  writePointer,
} from './data';

export type InputValue = string | boolean | string[];

export interface SurfaceInput {
  /** The component's id, plus its template item when it has one. */
  key: string;
  component: SurfaceComponent;
  scope: string;
  kind: 'text' | 'flag' | 'list';
  /** The data model pointer the input writes, when its value is a binding. */
  pointer?: string;
}

export const inputKey = (id: string, scope: string): string =>
  scope === '' ? id : `${id}:${scope}`;

/** The property an input component holds its value in, and what kind it is; null for a component that takes no input. */
export function inputOf(component: SurfaceComponent, scope = ''): SurfaceInput | null {
  if (!hasKey(SURFACE_INPUTS, component.component)) {
    return null;
  }
  const draft = component.component === 'vera.MessageDraft';
  if (draft && component.editable !== true) {
    return null;
  }
  const value = component[draft ? 'body' : 'value'];
  if (value === undefined) {
    return null;
  }
  let kind: SurfaceInput['kind'] = 'text';
  if (component.component === 'CheckBox') {
    kind = 'flag';
  } else if (component.component === 'ChoicePicker' || component.component === 'vera.Gallery') {
    kind = 'list';
  }
  return {
    key: inputKey(component.id, scope),
    component,
    scope,
    kind,
    ...(isBinding(value) && { pointer: absolutePointer(value['@path'], scope) || '/' }),
  };
}

/** What an input shows: what the person set, else what the surface (or its data model) says. */
export function inputValue(
  input: SurfaceInput,
  data: unknown,
  local: Readonly<Record<string, InputValue>>,
): InputValue {
  const value =
    input.component[input.component.component === 'vera.MessageDraft' ? 'body' : 'value'];
  if (input.pointer == null && hasKey(local, input.key)) {
    return local[input.key];
  }
  if (input.kind === 'flag') {
    return resolveValue(value, data, input.scope) === true;
  }
  if (input.kind === 'list') {
    return resolveList(value, data, input.scope);
  }
  /** Whole, unlike a string that is only shown: what an input holds is what is sent back. */
  const held = resolveValue(value, data, input.scope);
  return typeof held === 'string' ? held : displayText(held);
}

export function surfaceInputs(surface: SurfaceState, data: unknown): SurfaceInput[] {
  const inputs: SurfaceInput[] = [];
  const seen = new Set<string>();
  walkSurface(surface, data, (component, scope) => {
    const input = inputOf(component, scope);
    if (input != null && !seen.has(input.key)) {
      seen.add(input.key);
      inputs.push(input);
    }
  });
  return inputs;
}

export function surfaceValues(
  surface: SurfaceState,
  data: unknown,
  local: Readonly<Record<string, InputValue>>,
): Record<string, InputValue> {
  return Object.fromEntries(
    surfaceInputs(surface, data).map((input) => [input.key, inputValue(input, data, local)]),
  );
}

/** The words a component shows, which is what a button that holds it is called by. */
export function visibleText(
  surface: SurfaceState,
  id: string,
  data: unknown,
  scope: string,
): string {
  const component = surface.components.get(id);
  if (component?.component === 'Text') {
    return resolveText(component.text, data, scope);
  }
  if (component?.children === undefined) {
    return '';
  }
  return childRefs(component.children, data, scope)
    .map((child) => visibleText(surface, child.id, data, child.scope))
    .filter(Boolean)
    .join(' ');
}

/** The component and template item a key of `inputKey` names. */
export function splitKey(key: string): { id: string; scope: string } {
  const at = key.indexOf(':');
  return at < 0 ? { id: key, scope: '' } : { id: key.slice(0, at), scope: key.slice(at + 1) };
}

const MAX_VALUE_ITEMS = 50;

function isValueOf(kind: SurfaceInput['kind'], value: unknown): value is InputValue {
  if (kind === 'flag') {
    return typeof value === 'boolean';
  }
  /** An input is sent whole, so a long one is not cut to the length of a string that is only shown. */
  if (kind === 'text') {
    return typeof value === 'string' && value.length <= SURFACE_LIMITS.drawnText;
  }
  return (
    Array.isArray(value) &&
    value.length <= MAX_VALUE_ITEMS &&
    value.every((item) => typeof item === 'string' && item.length <= SURFACE_LIMITS.text)
  );
}

/**
 * Values a person gave, checked against the inputs the surface has and put where each is held: in the data model when the input is
 * bound, beside it otherwise. A key that names no input, or a value of another kind, is dropped.
 */
export function applyValues(
  surface: SurfaceState,
  data: unknown,
  values: Readonly<Record<string, unknown>>,
): {
  data: unknown;
  local: Record<string, InputValue>;
  values: Record<string, InputValue>;
} {
  let held = data;
  const local: Record<string, InputValue> = {};
  const kept: Record<string, InputValue> = {};
  for (const [key, value] of Object.entries(values)) {
    const { id, scope } = splitKey(key);
    const component = surface.components.get(id);
    const input = component == null ? null : inputOf(component, scope);
    if (input == null || !isValueOf(input.kind, value)) {
      continue;
    }
    kept[input.key] = value;
    if (input.pointer != null) {
      held = writePointer(held, input.pointer, value);
    } else {
      local[input.key] = value;
    }
  }
  return { data: held, local, values: kept };
}
