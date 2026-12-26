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
export type ScriptRequest = { method: string; url: string };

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

/** Nodes that only hold other nodes, walked as they are. */
const PLAIN_NODES = new Set([
  'ArrayExpression',
  'AwaitExpression',
  'BinaryExpression',
  'BlockStatement',
  'BreakStatement',
  'ChainExpression',
  'ConditionalExpression',
  'ContinueStatement',
  'DoWhileStatement',
  'EmptyStatement',
  'ExpressionStatement',
  'ForStatement',
  'ForOfStatement',
  'IfStatement',
  'LogicalExpression',
  'ReturnStatement',
  'SequenceExpression',
  'SpreadElement',
  'SwitchCase',
  'SwitchStatement',
  'TemplateElement',
  'ThrowStatement',
  'TryStatement',
  'VariableDeclaration',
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

/** Records the names a pattern declares; a default value inside it is walked like any expression. */
function declare(pattern: AnyNode, names: Set<string>, client: string): void {
  switch (pattern.type) {
    case 'Identifier': {
      const name = String(pattern.name);
      if (name === client || Object.prototype.hasOwnProperty.call(GLOBALS, name)) {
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

/** Every name the script declares, wherever it does: scopes are not told apart, a name declared is one of its own. */
function declaredNames(node: AnyNode, names: Set<string>, client: string): void {
  if (node.type === 'VariableDeclarator') {
    declare(node.id as AnyNode, names, client);
  } else if (/Function/.test(node.type)) {
    if (node.id != null) {
      declare(node.id as AnyNode, names, client);
    }
    for (const param of node.params as AnyNode[]) {
      declare(param, names, client);
    }
  } else if (node.type === 'CatchClause' && node.param != null) {
    declare(node.param as AnyNode, names, client);
  }
  for (const child of children(node)) {
    declaredNames(child, names, client);
  }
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

function reader(names: ReadonlySet<string>, object: string, method: string) {
  const requests: ScriptRequest[] = [];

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
      /* A header can override the method the request is judged by. */
      if (found.has(name) || name === 'headers') {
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
    requests.push({ method: String(verb?.value), url: urlText(url as AnyNode) });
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
    if (target.type === 'Identifier' && !names.has(String(target.name))) {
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
      const global = target.type === 'Identifier' && !names.has(String(target.name));
      if (global ? !GLOBALS[String(target.name)]?.has(name) : !METHODS.has(name)) {
        refuse();
      }
      if (!global) {
        walk(target);
      }
    } else if (callee.type === 'Identifier') {
      /* A function of the script's own, or a global that is one. A global never is a declared name. */
      const name = String(callee.name);
      if (!names.has(name) && !Object.prototype.hasOwnProperty.call(GLOBALS, name)) {
        refuse();
      }
    } else {
      refuse();
    }
    (node.arguments as AnyNode[]).forEach(walk);
  };

  function walk(node: AnyNode): void {
    switch (node.type) {
      case 'Literal':
        return;
      case 'Identifier': {
        const name = String(node.name);
        if (!names.has(name) && !VALUE_GLOBALS.has(name)) {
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
      case 'VariableDeclarator':
        if (node.init != null) {
          walk(node.init as AnyNode);
        }
        pattern(node.id as AnyNode);
        return;
      case 'AssignmentExpression': {
        const left = node.left as AnyNode;
        if (left.type === 'MemberExpression') {
          member(left);
        } else if (left.type !== 'Identifier' || !names.has(String(left.name))) {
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
      case 'FunctionDeclaration':
        (node.params as AnyNode[]).forEach(pattern);
        walk(node.body as AnyNode);
        return;
      case 'CatchClause':
        walk(node.body as AnyNode);
        return;
      default:
        if (!PLAIN_NODES.has(node.type)) {
          refuse();
        }
        children(node).forEach(walk);
    }
  }

  /** The default values a pattern holds: its names were declared, and its keys checked, on the first pass. */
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
    const names = new Set<string>();
    declaredNames(script, names, object);
    const { walk, requests } = reader(names, object, method);
    walk(script);
    return requests;
  } catch {
    return null;
  }
}
