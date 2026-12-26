import { parseExpressionAt } from 'acorn';
import type { Node, TemplateLiteral } from 'acorn';

/**
 * Reads a script a connector's "execute" tool runs (Wix's `ExecuteWixAPI`): one async function that reaches the service only
 * through `<object>.<method>({ method, url })`. The answer is the list of requests it can make, or `null` when the code cannot be
 * proved to reach nothing else. It is an allowlist: a kind of node, a name or a property that is not listed here is `null`, so
 * code this reader does not understand asks.
 *
 * What the lists keep out: any way to a function the script did not write itself (`constructor`, `__proto__`, `prototype`,
 * `call`, `apply`, `bind`, a computed property that is not a number, a property of a global that is not listed, a global used as
 * a value), any name not declared in the script (`fetch`, `eval`, `Function`, `globalThis`, `this`, `import`), and any use of
 * the client other than the request call with a literal `method` and `url`.
 */
export type ScriptRequest = {
  method: string;
  url: string;
  /** Made inside a loop or a function of the script, so possibly more than once. */
  repeated?: true;
  /** The name or title the request's body is written with, where it is written out. */
  title?: string;
};

/** What a `${...}` of a URL becomes: a character no rule's host or path accepts, so only a query string can hold one. */
const PART = '\u0001';

const FORBIDDEN_PROPERTIES = new Set([
  '__proto__',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
  'apply',
  'bind',
  'call',
  'callee',
  'caller',
  'constructor',
  'prototype',
]);

/** Globals the script may name, each with the properties it may read of it. */
const GLOBALS: Record<string, ReadonlySet<string>> = {
  Array: new Set(['from', 'isArray']),
  Boolean: new Set(),
  Date: new Set(['now', 'parse', 'UTC']),
  Error: new Set(),
  JSON: new Set(['parse', 'stringify']),
  Map: new Set(),
  Math: new Set(['abs', 'ceil', 'floor', 'max', 'min', 'round', 'trunc', 'sign']),
  Number: new Set(['isFinite', 'isInteger', 'isNaN', 'parseFloat', 'parseInt']),
  Object: new Set(['assign', 'entries', 'fromEntries', 'keys', 'values']),
  Promise: new Set(['all', 'allSettled', 'resolve']),
  RegExp: new Set(),
  Set: new Set(),
  String: new Set(),
  URLSearchParams: new Set(),
  console: new Set(['log']),
  decodeURIComponent: new Set(),
  encodeURIComponent: new Set(),
  isNaN: new Set(),
  parseFloat: new Set(),
  parseInt: new Set(),
  undefined: new Set(),
};

/** Names a script may never declare, beside the globals above: what would reach outside if a later use were not the script's own. */
const CAPABILITIES = new Set(
  (
    'AsyncFunction Atomics Buffer Bun Deno EventSource FinalizationRegistry Function Headers Proxy Reflect Request Response Symbol WeakRef ' +
    'WebAssembly WebSocket XMLHttpRequest arguments caches eval exports fetch global globalThis import importScripts module navigator ' +
    'postMessage process queueMicrotask require self setImmediate setInterval setTimeout this window'
  ).split(' '),
);

/** Globals that are safe handed to `.map`/`.filter` as they are. */
const VALUE_GLOBALS = new Set(['Boolean', 'Number', 'String', 'undefined']);
const CONSTRUCTORS = new Set(['Date', 'Error', 'Map', 'Set', 'URLSearchParams']);

/** Methods a script may call on a value of its own. */
const METHODS = new Set(
  (
    'add at catch concat endsWith entries every filter finally find findIndex findLast flat flatMap forEach ' +
    'get getDate getFullYear getMonth getTime has includes indexOf join json keys lastIndexOf localeCompare map ' +
    'match matchAll padEnd padStart pop push reduce replace replaceAll reverse set shift slice some sort splice ' +
    'split startsWith substring test then toFixed toISOString toLocaleDateString toLocaleString toLowerCase ' +
    'toString toUpperCase trim unshift values'
  ).split(' '),
);

/** What a request may carry: what it asks and of which site. Anything else (a header, a method under another name) asks. */
const REQUEST_OPTIONS = new Set(['body', 'method', 'params', 'scope', 'siteId', 'url']);

/** Nodes that only hold other nodes, walked as they are. */
const PLAIN_NODES = new Set([
  'ArrayExpression',
  'AwaitExpression',
  'BinaryExpression',
  'BreakStatement',
  'ChainExpression',
  'ConditionalExpression',
  'ContinueStatement',
  'DoWhileStatement',
  'EmptyStatement',
  'ExpressionStatement',
  'IfStatement',
  'LogicalExpression',
  'ReturnStatement',
  'SequenceExpression',
  'SpreadElement',
  'SwitchCase',
  'TemplateElement',
  'ThrowStatement',
  'TryStatement',
  'WhileStatement',
]);

type AnyNode = Node & Record<string, unknown>;

class NotARead extends Error {}

const refuse = (): never => {
  throw new NotARead();
};

const isNode = (value: unknown): value is AnyNode =>
  value != null && typeof value === 'object' && typeof (value as AnyNode).type === 'string';

/** Every node under `node`, one level down. */
function children(node: AnyNode): AnyNode[] {
  return Object.values(node)
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .filter(isNode);
}

/** The name of a property written plainly (`a.b`, `{ b: 1 }`, `{ 'b': 1 }`); a computed or forbidden one refuses. */
function propertyName(key: AnyNode, computed: unknown): string {
  if (computed === true) {
    return refuse();
  }
  const name = key.type === 'Identifier' ? String(key.name) : String(key.value);
  return FORBIDDEN_PROPERTIES.has(name) ? refuse() : name;
}

/**
 * The names a pattern declares, added to `names`. A global, the client or a capability is refused wherever it is declared: a
 * parameter, a destructured key, a `catch` or a function's name. A default value inside it is walked like any expression.
 */
function declare(pattern: AnyNode, names: Set<string>, client: string): void {
  switch (pattern.type) {
    case 'Identifier': {
      const name = String(pattern.name);
      if (
        name === client ||
        CAPABILITIES.has(name) ||
        Object.prototype.hasOwnProperty.call(GLOBALS, name)
      ) {
        refuse();
      }
      names.add(name);
      return;
    }
    case 'ArrayPattern':
      for (const element of pattern.elements as Array<AnyNode | null>) {
        if (element != null) {
          declare(element, names, client);
        }
      }
      return;
    case 'ObjectPattern':
      for (const property of pattern.properties as AnyNode[]) {
        if (property.type === 'RestElement') {
          declare(property.argument as AnyNode, names, client);
          continue;
        }
        propertyName(property.key as AnyNode, property.computed);
        declare(property.value as AnyNode, names, client);
      }
      return;
    case 'AssignmentPattern':
      declare(pattern.left as AnyNode, names, client);
      return;
    case 'RestElement':
      declare(pattern.argument as AnyNode, names, client);
      return;
    default:
      refuse();
  }
}

/** What the statements of one block declare themselves (not what blocks inside them do). */
function blockNames(statements: readonly AnyNode[], client: string): Set<string> {
  const names = new Set<string>();
  for (const statement of statements) {
    if (statement.type === 'VariableDeclaration') {
      for (const declarator of statement.declarations as AnyNode[]) {
        declare(declarator.id as AnyNode, names, client);
      }
    } else if (statement.type === 'FunctionDeclaration') {
      declare(statement.id as AnyNode, names, client);
    }
  }
  return names;
}

/** The text of a `url`: a literal, or a template whose `${...}` are each one `PART`. */
function urlText(node: AnyNode): string {
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return node.value;
  }
  if (node.type !== 'TemplateLiteral') {
    return refuse();
  }
  /* `cooked` is null for an escape that means nothing, which only a tagged template may hold. */
  const parts = (node as unknown as TemplateLiteral).quasis.map(
    (quasi) => quasi.value.cooked ?? refuse(),
  );
  return parts.join(PART);
}

const TITLE_KEYS = new Set(['name', 'title', 'subject']);

/** The properties written out in an object literal, by name. */
function written(node: AnyNode | undefined): Array<[string, AnyNode]> {
  if (node?.type !== 'ObjectExpression') {
    return [];
  }
  return (node.properties as AnyNode[]).flatMap((property): Array<[string, AnyNode]> => {
    const key = property.key as AnyNode | undefined;
    return key == null
      ? []
      : [[String(key.type === 'Identifier' ? key.name : key.value), property.value as AnyNode]];
  });
}

/** The name or title written in a request's body or its single wrapper, never deeper: that is another thing's name. */
function titleIn(body: AnyNode): string | undefined {
  const top = written(body);
  const held = [...top, ...(top.length === 1 ? written(top[0][1]) : [])];
  for (const [key, value] of held) {
    if (TITLE_KEYS.has(key) && value.type === 'Literal' && typeof value.value === 'string') {
      return value.value;
    }
  }
  return undefined;
}

function reader(object: string, method: string) {
  const requests: ScriptRequest[] = [];
  /* The lexical scopes around the node being read, innermost last: a name is the script's own only where one of them declares it. */
  const scopes: ReadonlySet<string>[] = [];
  /* The script is one function: a request deeper in functions or in a loop may be made again. */
  let functions = 0;
  let loops = 0;
  const own = (name: string): boolean => scopes.some((scope) => scope.has(name));
  const within = (names: ReadonlySet<string>, read: () => void): void => {
    scopes.push(names);
    read();
    scopes.pop();
  };

  const request = (node: AnyNode): void => {
    const [options, ...rest] = node.arguments as AnyNode[];
    if (options?.type !== 'ObjectExpression' || rest.length > 0) {
      refuse();
    }
    const found = new Map<string, AnyNode>();
    for (const property of options.properties as AnyNode[]) {
      if (property.type !== 'Property' || property.kind !== 'init' || property.method === true) {
        refuse();
      }
      const name = propertyName(property.key as AnyNode, property.computed);
      /* A header, or a method under another name, can override the one the request is judged by. */
      if (found.has(name) || !REQUEST_OPTIONS.has(name)) {
        refuse();
      }
      found.set(name, property.value as AnyNode);
      walk(property.value as AnyNode);
    }
    const verb = found.get('method');
    const url = found.get('url');
    if (verb?.type !== 'Literal' || typeof verb.value !== 'string' || url == null) {
      refuse();
    }
    const body = found.get('body');
    const title = body == null ? undefined : titleIn(body);
    requests.push({
      method: String(verb?.value),
      url: urlText(url as AnyNode),
      ...((loops > 0 || functions > 1) && { repeated: true }),
      ...(title != null && { title }),
    });
  };

  const member = (node: AnyNode): void => {
    const target = node.object as AnyNode;
    const property = node.property as AnyNode;
    if (node.computed === true) {
      if (property.type !== 'Literal' || typeof property.value !== 'number') {
        refuse();
      }
      walk(target);
      return;
    }
    const name = propertyName(property, false);
    if (target.type === 'Identifier' && !own(String(target.name))) {
      if (!GLOBALS[String(target.name)]?.has(name)) {
        refuse();
      }
      return;
    }
    walk(target);
  };

  const called = (node: AnyNode): void => {
    const callee = node.callee as AnyNode;
    if (callee.type === 'MemberExpression' && callee.computed !== true) {
      const target = callee.object as AnyNode;
      const name = propertyName(callee.property as AnyNode, false);
      if (target.type === 'Identifier' && target.name === object) {
        if (name !== method) {
          refuse();
        }
        request(node);
        return;
      }
      const global = target.type === 'Identifier' && !own(String(target.name));
      if (global ? !GLOBALS[String(target.name)]?.has(name) : !METHODS.has(name)) {
        refuse();
      }
      if (!global) {
        walk(target);
      }
    } else if (callee.type === 'Identifier') {
      /* A function of the script's own, or a global that is one. A global never is a declared name. */
      const name = String(callee.name);
      if (!own(name) && !Object.prototype.hasOwnProperty.call(GLOBALS, name)) {
        refuse();
      }
    } else {
      refuse();
    }
    (node.arguments as AnyNode[]).forEach(walk);
  };

  function walk(node: AnyNode): void {
    const loop = node.type.startsWith('For') || node.type.endsWith('WhileStatement');
    const fn = node.type.includes('Function');
    loops += loop ? 1 : 0;
    functions += fn ? 1 : 0;
    read(node);
    loops -= loop ? 1 : 0;
    functions -= fn ? 1 : 0;
  }

  function read(node: AnyNode): void {
    switch (node.type) {
      case 'Literal':
        return;
      case 'Identifier': {
        const name = String(node.name);
        if (!own(name) && !VALUE_GLOBALS.has(name)) {
          refuse();
        }
        return;
      }
      case 'MemberExpression':
        member(node);
        return;
      case 'CallExpression':
        called(node);
        return;
      case 'NewExpression': {
        const callee = node.callee as AnyNode;
        if (callee.type !== 'Identifier' || !CONSTRUCTORS.has(String(callee.name))) {
          refuse();
        }
        (node.arguments as AnyNode[]).forEach(walk);
        return;
      }
      case 'ObjectExpression':
        for (const property of node.properties as AnyNode[]) {
          if (property.type === 'SpreadElement') {
            walk(property.argument as AnyNode);
            continue;
          }
          propertyName(property.key as AnyNode, property.computed);
          walk(property.value as AnyNode);
        }
        return;
      case 'TemplateLiteral':
        (node.expressions as AnyNode[]).forEach(walk);
        return;
      case 'VariableDeclaration':
        /* `var` is hoisted past the blocks these scopes follow. */
        if (node.kind !== 'const' && node.kind !== 'let') {
          refuse();
        }
        for (const declarator of node.declarations as AnyNode[]) {
          declare(declarator.id as AnyNode, new Set(), object);
          if (declarator.init != null) {
            walk(declarator.init as AnyNode);
          }
          pattern(declarator.id as AnyNode);
        }
        return;
      case 'BlockStatement':
        within(blockNames(node.body as AnyNode[], object), () =>
          (node.body as AnyNode[]).forEach(walk),
        );
        return;
      case 'SwitchStatement': {
        walk(node.discriminant as AnyNode);
        const cases = node.cases as AnyNode[];
        const statements = cases.flatMap((each) => each.consequent as AnyNode[]);
        within(blockNames(statements, object), () =>
          cases.forEach((each) => children(each).forEach(walk)),
        );
        return;
      }
      case 'ForStatement':
      case 'ForOfStatement': {
        const head = (node.type === 'ForStatement' ? node.init : node.left) as AnyNode | null;
        within(blockNames(head == null ? [] : [head], object), () => children(node).forEach(walk));
        return;
      }
      case 'AssignmentExpression': {
        const left = node.left as AnyNode;
        if (left.type === 'MemberExpression') {
          member(left);
        } else if (left.type !== 'Identifier' || !own(String(left.name))) {
          refuse();
        }
        walk(node.right as AnyNode);
        return;
      }
      case 'UpdateExpression':
      case 'UnaryExpression':
        walk(node.argument as AnyNode);
        return;
      case 'ArrowFunctionExpression':
      case 'FunctionExpression':
      case 'FunctionDeclaration': {
        const names = new Set<string>();
        if (node.id != null) {
          declare(node.id as AnyNode, names, object);
        }
        const params = node.params as AnyNode[];
        for (const param of params) {
          declare(param, names, object);
        }
        within(names, () => {
          params.forEach(pattern);
          walk(node.body as AnyNode);
        });
        return;
      }
      case 'CatchClause': {
        const names = new Set<string>();
        if (node.param != null) {
          declare(node.param as AnyNode, names, object);
        }
        within(names, () => walk(node.body as AnyNode));
        return;
      }
      default:
        if (!PLAIN_NODES.has(node.type)) {
          refuse();
        }
        children(node).forEach(walk);
    }
  }

  /** The default values a pattern holds: its names and keys were checked when it was declared. */
  function pattern(node: AnyNode): void {
    if (node.type === 'AssignmentPattern') {
      walk(node.right as AnyNode);
    }
    children(node).forEach((child) => {
      if (child.type !== 'Identifier') {
        pattern(child.type === 'Property' ? (child.value as AnyNode) : child);
      }
    });
  }

  return { walk, requests };
}

/** The requests `code` can make through `client` (`wix.request`), or `null` when it cannot be shown to make no other. */
export function scriptRequests(code: string, client: string): ScriptRequest[] | null {
  const [object, method] = client.split('.');
  try {
    const script = parseExpressionAt(code, 0, { ecmaVersion: 'latest' }) as unknown as AnyNode;
    if (
      (script.type !== 'ArrowFunctionExpression' && script.type !== 'FunctionExpression') ||
      script.async !== true ||
      !/^[\s;]*$/.test(code.slice(script.end))
    ) {
      return null;
    }
    const { walk, requests } = reader(object, method);
    walk(script);
    return requests;
  } catch {
    return null;
  }
}
