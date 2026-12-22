/**
 * The validator and state reducer of the agent-to-renderer messages (`createSurface`, `updateComponents`, `updateDataModel`,
 * `deleteSurface`). Pure and fail closed: the first thing outside the subset ends the surface, with an error in the shape of the
 * renderer's own `error` message.
 */
import {
  A2UI_VERSION,
  BASIC_CATALOG_ID,
  SURFACE_ACTIONS,
  SURFACE_CATALOG,
  SURFACE_LIMITS,
  VERA_CATALOG_ID,
} from './catalog';
import type { PropKind } from './catalog';
import {
  childRefs,
  hasKey,
  isBinding,
  isObject,
  isSafeKey,
  pointerSegments,
  writePointer,
} from './data';

export interface SurfaceError {
  code: 'VALIDATION_FAILED' | 'UNSUPPORTED_VERSION';
  /** A JSON pointer to what failed, inside the message list. */
  path: string;
  message: string;
  surfaceId: string;
}

export interface SurfaceComponent {
  id: string;
  component: string;
  [prop: string]: unknown;
}

export interface SurfaceState {
  surfaceId: string;
  components: ReadonlyMap<string, SurfaceComponent>;
  data: unknown;
}

export type SurfacesState = ReadonlyMap<string, SurfaceState>;

const MESSAGE_KINDS = [
  'createSurface',
  'updateComponents',
  'updateDataModel',
  'deleteSurface',
] as const;
type MessageKind = (typeof MESSAGE_KINDS)[number];

const BODY_KEYS: Readonly<Record<MessageKind, readonly string[]>> = {
  createSurface: ['surfaceId', 'catalogId', 'sendDataModel', 'components', 'dataModel', 'metadata'],
  updateComponents: ['surfaceId', 'components'],
  updateDataModel: ['surfaceId', 'path', 'value'],
  deleteSurface: ['surfaceId'],
};

const COMPONENT_ID = /^[\p{XID_Start}_][\p{XID_Continue}]*$/u;
const COMMON_KEYS: Readonly<Record<string, true>> = {
  id: true,
  component: true,
  '@catalogId': true,
  '@accessibility': true,
  '@metadata': true,
};
const ACCESSIBILITY_KEYS: Readonly<Record<string, true>> = {
  label: true,
  description: true,
  live: true,
  hidden: true,
};

class Invalid extends Error {
  constructor(
    readonly path: string,
    message: string,
    readonly code: SurfaceError['code'] = 'VALIDATION_FAILED',
  ) {
    super(message);
  }
}

function fail(path: string, message: string): never {
  throw new Invalid(path, message);
}

function onlyKeys(value: object, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail(`${path}/${key}`, `"${key}" is not part of this object`);
    }
  }
}

/** Plain JSON inside the depth cap, with no `@` key and no key that reaches a prototype. */
function checkJson(value: unknown, path: string, depth = 0): void {
  if (depth > SURFACE_LIMITS.dataDepth) {
    fail(path, 'nested too deeply');
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      fail(path, 'not a JSON number');
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => checkJson(item, `${path}/${index}`, depth + 1));
    return;
  }
  if (!isObject(value)) {
    fail(path, 'not JSON');
  }
  for (const [key, item] of Object.entries(value)) {
    if (!isSafeKey(key)) {
      fail(`${path}/${key}`, 'this key is not allowed');
    }
    checkJson(item, `${path}/${key}`, depth + 1);
  }
}

function checkBindingPath(value: { '@path': string }, path: string): void {
  onlyKeys(value, ['@path'], path);
  const target = value['@path'];
  const absolute = target.startsWith('/') ? target : `/${target}`;
  if (pointerSegments(absolute) == null) {
    fail(path, 'not a JSON pointer');
  }
}

/** A literal that satisfies `accepts`, or a `{"@path"}` binding. A function call is not part of the subset. */
function dynamic(
  value: unknown,
  path: string,
  accepts: (literal: unknown) => boolean,
  what: string,
): void {
  if (isBinding(value)) {
    checkBindingPath(value, path);
    return;
  }
  if (!accepts(value)) {
    fail(path, `expected ${what} or {"@path"}`);
  }
}

const isString = (value: unknown): boolean => typeof value === 'string';
const isStringList = (value: unknown): boolean => Array.isArray(value) && value.every(isString);

function checkId(value: unknown, path: string): void {
  if (
    typeof value !== 'string' ||
    value.length > SURFACE_LIMITS.id ||
    !COMPONENT_ID.test(value) ||
    !isSafeKey(value)
  ) {
    fail(path, 'not a component id');
  }
}

function checkAnyValue(value: unknown, path: string): void {
  if (isBinding(value)) {
    checkBindingPath(value, path);
    return;
  }
  if (isObject(value) && Object.keys(value).some((key) => /^@([^@]|$)/.test(key))) {
    fail(path, 'functions are not part of the card language here');
  }
  checkJson(value, path);
}

/** A context value may hold bindings at any level: they are read when the button is pressed. */
function checkContextValue(value: unknown, path: string, depth = 0): void {
  if (depth > SURFACE_LIMITS.dataDepth) {
    fail(path, 'nested too deeply');
  }
  if (isBinding(value)) {
    checkBindingPath(value, path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => checkContextValue(item, `${path}/${index}`, depth + 1));
    return;
  }
  if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (!isSafeKey(key) || /^@([^@]|$)/.test(key)) {
        fail(`${path}/${key}`, 'functions are not part of the card language here');
      }
      checkContextValue(item, `${path}/${key}`, depth + 1);
    }
    return;
  }
  checkJson(value, path);
}

function checkAction(value: unknown, path: string): void {
  if (!isObject(value) || !isObject(value.event)) {
    fail(path, 'an action is {"event": {"name", "context"}}');
  }
  onlyKeys(value, ['event'], path);
  const event = value.event as Record<string, unknown>;
  onlyKeys(event, ['name', 'context', 'userMessage'], `${path}/event`);
  if (!(SURFACE_ACTIONS as readonly unknown[]).includes(event.name)) {
    fail(`${path}/event/name`, `the actions are ${SURFACE_ACTIONS.join(', ')}`);
  }
  if (event.userMessage !== undefined) {
    dynamic(event.userMessage, `${path}/event/userMessage`, isString, 'a string');
  }
  const context = event.context;
  if (context !== undefined) {
    if (!isObject(context)) {
      fail(`${path}/event/context`, 'context is an object');
    }
    checkContextValue(context, `${path}/event/context`);
  }
  const given = isObject(context) ? context : {};
  if (event.name === 'open') {
    dynamic(given.url, `${path}/event/context/url`, isString, 'a url string');
  }
  if (event.name === 'call_tool') {
    if (typeof given.tool !== 'string' || given.tool === '') {
      fail(`${path}/event/context/tool`, 'call_tool names the tool as a literal string');
    }
    if (given.arguments !== undefined && !isObject(given.arguments)) {
      fail(`${path}/event/context/arguments`, 'arguments is an object');
    }
  }
}

function list(value: unknown, path: string, max: number, min = 0): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    fail(path, `expected a list of ${min} to ${max}`);
  }
  return value;
}

const PROP_CHECKS: Readonly<
  Record<Extract<PropKind, string>, (value: unknown, path: string) => void>
> = {
  dynString: (value, path) => dynamic(value, path, isString, 'a string'),
  dynBool: (value, path) =>
    dynamic(value, path, (literal) => typeof literal === 'boolean', 'a boolean'),
  dynStringList: (value, path) => dynamic(value, path, isStringList, 'a list of strings'),
  value: checkAnyValue,
  string: (value, path) => {
    if (!isString(value)) {
      fail(path, 'expected a string');
    }
  },
  number: (value, path) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      fail(path, 'expected a number');
    }
  },
  boolean: (value, path) => {
    if (typeof value !== 'boolean') {
      fail(path, 'expected a boolean');
    }
  },
  child: checkId,
  children: (value, path) => {
    if (Array.isArray(value)) {
      list(value, path, SURFACE_LIMITS.components).forEach((id, index) =>
        checkId(id, `${path}/${index}`),
      );
      return;
    }
    if (!isObject(value) || typeof value.path !== 'string') {
      fail(path, 'expected ids or {"componentId", "path"}');
    }
    onlyKeys(value, ['componentId', 'path'], path);
    checkId(value.componentId, `${path}/componentId`);
    checkBindingPath({ '@path': value.path }, `${path}/path`);
  },
  action: checkAction,
  tabs: (value, path) => {
    list(value, path, SURFACE_LIMITS.tabs, 1).forEach((tab, index) => {
      const at = `${path}/${index}`;
      if (!isObject(tab)) {
        fail(at, 'a tab is {"title", "child"}');
      }
      onlyKeys(tab, ['title', 'child'], at);
      dynamic(tab.title, `${at}/title`, isString, 'a string');
      checkId(tab.child, `${at}/child`);
    });
  },
  options: (value, path) => {
    list(value, path, SURFACE_LIMITS.options).forEach((option, index) => {
      const at = `${path}/${index}`;
      if (!isObject(option) || typeof option.value !== 'string' || option.value === '') {
        fail(at, 'an option is {"label", "value"}');
      }
      onlyKeys(option, ['label', 'value'], at);
      dynamic(option.label, `${at}/label`, isString, 'a string');
    });
  },
  columns: (value, path) => {
    list(value, path, SURFACE_LIMITS.columns, 1).forEach((column, index) => {
      const at = `${path}/${index}`;
      if (!isObject(column) || typeof column.key !== 'string' || !isString(column.label)) {
        fail(at, 'a column is {"key", "label"}');
      }
      onlyKeys(column, ['key', 'label', 'align'], at);
      if (column.align !== undefined && column.align !== 'start' && column.align !== 'end') {
        fail(`${at}/align`, 'align is start or end');
      }
    });
  },
};

function checkComponent(value: unknown, path: string, catalogId: string): SurfaceComponent {
  if (!isObject(value)) {
    fail(path, 'a component is an object');
  }
  checkId(value.id, `${path}/id`);
  const name = value.component;
  if (typeof name !== 'string' || !hasKey(SURFACE_CATALOG, name)) {
    fail(`${path}/component`, `unknown component "${String(name).slice(0, 80)}"`);
  }
  const own = value['@catalogId'] ?? catalogId;
  const allowed = name.startsWith('vera.')
    ? [VERA_CATALOG_ID]
    : [BASIC_CATALOG_ID, VERA_CATALOG_ID];
  if (typeof own !== 'string' || !allowed.includes(own)) {
    fail(`${path}/@catalogId`, `"${name}" is not in that catalog`);
  }
  const accessibility = value['@accessibility'];
  if (accessibility !== undefined) {
    if (!isObject(accessibility)) {
      fail(`${path}/@accessibility`, 'accessibility is an object');
    }
    for (const key of Object.keys(accessibility)) {
      if (!hasKey(ACCESSIBILITY_KEYS, key)) {
        fail(`${path}/@accessibility/${key}`, 'unknown accessibility attribute');
      }
    }
  }
  const spec = SURFACE_CATALOG[name];
  for (const [prop, held] of Object.entries(value)) {
    if (hasKey(COMMON_KEYS, prop)) {
      continue;
    }
    if (!hasKey(spec.props, prop)) {
      fail(`${path}/${prop}`, `"${name}" has no property "${prop}"`);
    }
    const kind = spec.props[prop];
    if (typeof kind !== 'string') {
      if (!kind.includes(held as string)) {
        fail(`${path}/${prop}`, `expected one of ${kind.join(', ')}`);
      }
      continue;
    }
    PROP_CHECKS[kind](held, `${path}/${prop}`);
  }
  for (const prop of spec.required) {
    if (value[prop] === undefined) {
      fail(`${path}/${prop}`, `"${name}" needs "${prop}"`);
    }
  }
  return value as SurfaceComponent;
}

function components(
  value: unknown,
  path: string,
  catalogId: string,
  into: Map<string, SurfaceComponent>,
): void {
  const items = list(value, path, SURFACE_LIMITS.components, 1);
  const seen = new Set<string>();
  items.forEach((item, index) => {
    const component = checkComponent(item, `${path}/${index}`, catalogId);
    if (seen.has(component.id)) {
      fail(`${path}/${index}/id`, `two components have the id "${component.id}"`);
    }
    seen.add(component.id);
    into.set(component.id, component);
  });
  if (into.size > SURFACE_LIMITS.components) {
    fail(path, `more than ${SURFACE_LIMITS.components} components`);
  }
}

interface Building {
  surfaceId: string;
  catalogId: string;
  components: Map<string, SurfaceComponent>;
  data: unknown;
}

function applyMessage(surfaces: Map<string, Building>, message: unknown, path: string): void {
  if (!isObject(message)) {
    fail(path, 'a message is an object');
  }
  if (message.version !== A2UI_VERSION) {
    throw new Invalid(`${path}/version`, 'only version 1.0 is read', 'UNSUPPORTED_VERSION');
  }
  const kinds = MESSAGE_KINDS.filter((kind) => message[kind] !== undefined);
  if (kinds.length !== 1) {
    fail(path, `a message carries exactly one of ${MESSAGE_KINDS.join(', ')}`);
  }
  const [kind] = kinds;
  onlyKeys(message, ['version', kind], path);
  const body = message[kind];
  const at = `${path}/${kind}`;
  if (!isObject(body)) {
    fail(at, 'expected an object');
  }
  onlyKeys(body, BODY_KEYS[kind], at);
  const surfaceId = body.surfaceId;
  if (typeof surfaceId !== 'string' || surfaceId === '' || surfaceId.length > SURFACE_LIMITS.id) {
    fail(`${at}/surfaceId`, 'a surface needs an id');
  }
  const existing = surfaces.get(surfaceId);
  if (kind === 'deleteSurface') {
    surfaces.delete(surfaceId);
    return;
  }
  if (kind === 'createSurface') {
    if (existing != null) {
      fail(`${at}/surfaceId`, 'this surface already exists');
    }
    const catalogId = body.catalogId ?? VERA_CATALOG_ID;
    if (catalogId !== VERA_CATALOG_ID && catalogId !== BASIC_CATALOG_ID) {
      fail(`${at}/catalogId`, 'unknown catalog');
    }
    const created: Building = { surfaceId, catalogId, components: new Map(), data: {} };
    if (body.dataModel !== undefined) {
      if (!isObject(body.dataModel)) {
        fail(`${at}/dataModel`, 'the data model is an object');
      }
      checkJson(body.dataModel, `${at}/dataModel`);
      created.data = body.dataModel;
    }
    if (body.components !== undefined) {
      components(body.components, `${at}/components`, catalogId, created.components);
    }
    surfaces.set(surfaceId, created);
    return;
  }
  if (existing == null) {
    fail(`${at}/surfaceId`, 'no such surface');
  }
  if (kind === 'updateComponents') {
    components(body.components, `${at}/components`, existing.catalogId, existing.components);
    return;
  }
  const target = body.path ?? '/';
  if (typeof target !== 'string' || pointerSegments(target) == null) {
    fail(`${at}/path`, 'not a JSON pointer');
  }
  if (body.value === undefined) {
    fail(`${at}/value`, 'updateDataModel needs a value');
  }
  checkJson(body.value, `${at}/value`);
  existing.data = writePointer(existing.data, target, body.value);
}

/** The ids a component points at, whatever its kind of property. */
function childIds(component: SurfaceComponent): string[] {
  const spec = SURFACE_CATALOG[component.component];
  return Object.entries(spec.props).flatMap(([prop, kind]) => {
    const value = component[prop];
    if (value === undefined) {
      return [];
    }
    if (kind === 'child') {
      return [value as string];
    }
    if (kind === 'children') {
      return Array.isArray(value) ? value : [(value as { componentId: string }).componentId];
    }
    if (kind === 'tabs') {
      return (value as Array<{ child: string }>).map((tab) => tab.child);
    }
    return [];
  });
}

/**
 * Every component instance of the drawn tree, depth first, with templates expanded. `enter` sees each one; a component that contains
 * itself, or a tree past the depth or node cap, ends the walk.
 */
export function walkSurface(
  components: ReadonlyMap<string, SurfaceComponent>,
  data: unknown,
  enter: (component: SurfaceComponent, scope: string) => void,
): void {
  const open = new Set<string>();
  let nodes = 0;
  const walk = (id: string, scope: string, depth: number) => {
    const component = components.get(id);
    if (component == null) {
      fail(`/${id}`, `no component has the id "${id}"`);
    }
    if (open.has(id)) {
      fail(`/${id}`, 'a component contains itself');
    }
    if (depth > SURFACE_LIMITS.depth) {
      fail(`/${id}`, `deeper than ${SURFACE_LIMITS.depth}`);
    }
    nodes += 1;
    if (nodes > SURFACE_LIMITS.nodes) {
      fail(`/${id}`, `more than ${SURFACE_LIMITS.nodes} drawn components`);
    }
    open.add(id);
    enter(component, scope);
    const children = component.children;
    if (isObject(children)) {
      const items = childRefs(children, data, scope);
      /** An empty list still has its template checked for a cycle. */
      if (items.length === 0) {
        walk(String(children.componentId), scope, depth + 1);
      }
      for (const item of items) {
        walk(item.id, item.scope, depth + 1);
      }
    } else {
      for (const child of childIds(component)) {
        walk(child, scope, depth + 1);
      }
    }
    open.delete(id);
  };
  walk('root', '', 1);
}

/** A root, no dangling reference, and a tree that stays inside the caps. */
function checkTree(surface: Building): void {
  if (!surface.components.has('root')) {
    fail('', 'no component has the id "root"');
  }
  for (const component of surface.components.values()) {
    for (const id of childIds(component)) {
      if (!surface.components.has(id)) {
        fail(`/${component.id}`, `no component has the id "${id}"`);
      }
    }
  }
  walkSurface(surface.components, surface.data, () => undefined);
}

export type SurfacesResult =
  | { ok: true; surfaces: SurfacesState }
  | { ok: false; error: SurfaceError };

/**
 * Apply agent-to-renderer messages in order, starting from `previous` (empty for a whole document). Either every message applies and
 * every surface that is left is a sound tree, or nothing does.
 */
export function reduceSurfaces(
  messages: unknown,
  previous: SurfacesState = new Map(),
): SurfacesResult {
  const surfaces = new Map<string, Building>();
  for (const [id, state] of previous) {
    surfaces.set(id, {
      surfaceId: id,
      catalogId: VERA_CATALOG_ID,
      components: new Map(state.components),
      data: state.data,
    });
  }
  let surfaceId = '';
  try {
    if (JSON.stringify(messages ?? null).length > SURFACE_LIMITS.chars) {
      fail('', `longer than ${SURFACE_LIMITS.chars} characters`);
    }
    list(messages, '', SURFACE_LIMITS.messages, 1).forEach((message, index) => {
      if (isObject(message)) {
        const body = Object.values(message).find(isObject);
        surfaceId = typeof body?.surfaceId === 'string' ? body.surfaceId : surfaceId;
      }
      applyMessage(surfaces, message, `/${index}`);
    });
    for (const surface of surfaces.values()) {
      surfaceId = surface.surfaceId;
      checkTree(surface);
    }
  } catch (error) {
    const invalid = error instanceof Invalid ? error : undefined;
    return {
      ok: false,
      error: {
        code: invalid?.code ?? 'VALIDATION_FAILED',
        path: invalid?.path ?? '',
        message: invalid?.message ?? 'the surface could not be read',
        surfaceId,
      },
    };
  }
  return { ok: true, surfaces };
}
