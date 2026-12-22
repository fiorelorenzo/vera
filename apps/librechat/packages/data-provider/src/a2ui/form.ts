/**
 * What a person fills in on a surface: the inputs of its drawn tree (templates expanded) and their values. The head reads them when a
 * button is pressed and the server reads the same list to check what came back, so a key or a value the surface never offered is
 * dropped. Pure.
 */
import { SURFACE_INPUTS } from './catalog';
import { walkSurface } from './validate';
import type { SurfaceState, SurfaceComponent } from './validate';
import {
  absolutePointer,
  hasKey,
  isBinding,
  resolveList,
  resolveText,
  resolveValue,
  displayText,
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
