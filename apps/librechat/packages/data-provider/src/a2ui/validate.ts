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
  SURFACE_INERT,
  SURFACE_LIMITS,
  SURFACE_RESULTS,
  VERA_CATALOG_ID,
} from './catalog';
import type { PropKind } from './catalog';
import {
  absolutePointer,
  childRefs,
  displayText,
  hasKey,
  isBinding,
  isObject,
  isSafeKey,
  pointerSegments,
  readPointer,
  resolveDeep,
  resolveList,
  resolveText,
  resolveValue,
  writePointer,
} from './data';
import { readRefs } from './references';
import type { SurfaceRef } from './references';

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
  /** Data the head fills in for the signed-in person before the surface shows it (`references.ts`). */
  refs: readonly SurfaceRef[];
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

function checkAccessibility(value: unknown, path: string): void {
  if (value === undefined) {
    return;
  }
  if (!isObject(value)) {
    fail(path, 'accessibility is an object');
  }
  onlyKeys(value, ['label', 'description', 'live', 'hidden'], path);
  for (const key of ['label', 'description'] as const) {
    if (value[key] !== undefined) {
      PROP_CHECKS.dynString(value[key], `${path}/${key}`);
    }
  }
  if (value.hidden !== undefined) {
    PROP_CHECKS.dynBool(value.hidden, `${path}/hidden`);
  }
  if (value.live !== undefined && !['off', 'polite', 'assertive'].includes(value.live as string)) {
    fail(`${path}/live`, 'live is off, polite or assertive');
  }
}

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
  checkAccessibility(value['@accessibility'], `${path}/@accessibility`);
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
  refs: readonly SurfaceRef[];
}

/** `metadata.extensions.vera_refs`: where in the data model each reference goes, and nothing else. */
function checkRefs(metadata: unknown, path: string): SurfaceRef[] {
  if (metadata === undefined) {
    return [];
  }
  if (!isObject(metadata)) {
    fail(path, 'metadata is an object');
  }
  onlyKeys(metadata, ['extensions'], path);
  const extensions = metadata.extensions;
  if (extensions === undefined) {
    return [];
  }
  if (!isObject(extensions)) {
    fail(`${path}/extensions`, 'extensions is an object');
  }
  onlyKeys(extensions, ['vera_refs'], `${path}/extensions`);
  if (extensions.vera_refs === undefined) {
    return [];
  }
  const refs = readRefs(extensions.vera_refs);
  if (refs == null) {
    fail(
      `${path}/extensions/vera_refs`,
      `at most ${SURFACE_LIMITS.refs} references, each to a place of the data model`,
    );
  }
  return refs;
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
    const created: Building = {
      surfaceId,
      catalogId,
      components: new Map(),
      data: {},
      refs: checkRefs(body.metadata, `${at}/metadata`),
    };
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

/** Whether a component, and so everything under it, is taken away from assistive technology. */
const isHidden = (component: SurfaceComponent): boolean => {
  const accessibility = component['@accessibility'];
  return (
    isObject(accessibility) && accessibility.hidden !== undefined && accessibility.hidden !== false
  );
};

/** A tool's result is only ever read through a reference to the call: a surface cannot write one itself. */
function checkResult(
  component: SurfaceComponent,
  refs: readonly SurfaceRef[],
  scope: string,
): void {
  const result = component.result;
  const pointer = isBinding(result) ? absolutePointer(result['@path'], scope) : null;
  const referenced =
    pointer != null &&
    refs.some(
      (ref) =>
        ref.kind === 'call' && (pointer === ref.target || pointer.startsWith(`${ref.target}/`)),
    );
  if (!referenced) {
    fail(
      `/${component.id}/result`,
      `"${component.component}" reads its result from a reference to the tool call`,
    );
  }
}

/**
 * Every component instance of the drawn tree, depth first, with templates expanded. `enter` sees each one; a component that contains
 * itself, a tree past the depth or node cap, something pressable under a button or a hidden component, or a card given a result no
 * reference holds, ends the walk.
 */
export function walkSurface(
  surface: Pick<SurfaceState, 'components' | 'refs'>,
  data: unknown,
  enter: (component: SurfaceComponent, scope: string) => void,
): void {
  const open = new Set<string>();
  let nodes = 0;
  const walk = (id: string, scope: string, depth: number, inert: boolean) => {
    const component = surface.components.get(id);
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
    const unreachable = inert || isHidden(component);
    if (unreachable && !hasKey(SURFACE_INERT, component.component)) {
      fail(`/${id}`, `"${component.component}" cannot sit under a Button or a hidden component`);
    }
    if (hasKey(SURFACE_RESULTS, component.component)) {
      checkResult(component, surface.refs, scope);
    }
    open.add(id);
    enter(component, scope);
    const below = unreachable || component.component === 'Button';
    const children = component.children;
    if (isObject(children)) {
      const items = childRefs(children, data, scope);
      /** An empty list still has its template checked, as its first item would be. */
      if (items.length === 0) {
        const list = absolutePointer(String(children.path), scope);
        walk(String(children.componentId), `${list === '/' ? '' : list}/0`, depth + 1, below);
      }
      for (const item of items) {
        walk(item.id, item.scope, depth + 1, below);
      }
    } else {
      for (const child of childIds(component)) {
        walk(child, scope, depth + 1, below);
      }
    }
    open.delete(id);
  };
  walk('root', '', 1, false);
}

/** What one instance puts on the page beside itself: how many things, and how many characters. */
function drawCost(component: SurfaceComponent, data: unknown, scope: string): [number, number] {
  let things = 0;
  let chars = 0;
  const words = (value: unknown) => {
    chars += resolveText(value, data, scope).length;
  };
  /** An input is drawn whole, so what it holds counts whole. */
  const filled = component.component === 'vera.MessageDraft' ? 'body' : 'value';
  const typed =
    component.component === 'TextField' ||
    (component.component === 'vera.MessageDraft' && component.editable === true);
  for (const [prop, kind] of Object.entries(SURFACE_CATALOG[component.component].props)) {
    const held = component[prop];
    if (held === undefined) {
      continue;
    }
    if (typed && prop === filled) {
      const whole = resolveValue(held, data, scope);
      chars += typeof whole === 'string' ? whole.length : 0;
    } else if (kind === 'dynString') {
      words(held);
    } else if (kind === 'dynStringList') {
      const items = resolveList(held, data, scope).slice(0, SURFACE_LIMITS.options);
      things += items.length;
      items.forEach((item) => words(item));
    } else if (kind === 'tabs' || kind === 'options' || kind === 'columns') {
      const items = held as Array<{ title?: unknown; label?: unknown }>;
      things += items.length;
      items.forEach((item) => words(item.title ?? item.label));
    } else if (kind === 'action') {
      const event = (held as { event: { context?: unknown } }).event;
      chars += JSON.stringify(resolveDeep(event.context ?? {}, data, scope)).length;
    } else if (prop === 'facts') {
      const facts = resolveValue(held, data, scope);
      for (const fact of Array.isArray(facts) ? facts.slice(0, SURFACE_LIMITS.facts) : []) {
        things += 1;
        if (isObject(fact)) {
          words(displayText(fact.label));
          words(displayText(fact.value));
        }
      }
    } else if (prop === 'rows') {
      const rows = resolveValue(held, data, scope);
      const columns = component.columns as Array<{ key: string }>;
      for (const row of Array.isArray(rows) ? rows.slice(0, SURFACE_LIMITS.rows) : []) {
        things += columns.length;
        for (const column of columns) {
          words(displayText(isObject(row) ? row[column.key] : undefined));
        }
      }
    } else if (prop === 'result') {
      /** A card draws at most a few dozen rows of a result. */
      things += 100;
    }
  }
  return [things, chars];
}

/** The tree walked and everything it would draw counted: a surface that would freeze the page is refused. */
function checkDrawing(surface: Pick<SurfaceState, 'components' | 'refs'>, data: unknown): void {
  let drawn = 0;
  let chars = 0;
  walkSurface(surface, data, (component, scope) => {
    const [things, words] = drawCost(component, data, scope);
    drawn += 1 + things;
    chars += words;
    if (drawn > SURFACE_LIMITS.drawn || chars > SURFACE_LIMITS.drawnText) {
      fail(`/${component.id}`, 'the surface draws too much');
    }
  });
}

/** Whether a surface still is inside the caps with the data it has now: resolved references can grow it. */
export function surfaceFits(surface: SurfaceState, data: unknown): boolean {
  try {
    checkDrawing(surface, data);
    return true;
  } catch {
    return false;
  }
}

/** A root, no dangling reference, no data written where a reference goes, and a tree that stays inside the caps. */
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
  for (const ref of surface.refs) {
    if (readPointer(surface.data, ref.target) !== undefined) {
      fail(ref.target, 'the data model holds nothing where a reference goes');
    }
  }
  checkDrawing(surface, surface.data);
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
      refs: state.refs,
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
