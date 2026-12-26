import type { TToolApprovalPolicy } from 'librechat-data-provider';
import { scriptRequests } from './readScript';
import { isReadCall } from './readCalls';

const URL = 'https://www.wixapis.com/wix-data/v2/items';
const run = (body: string) => scriptRequests(`async () => { ${body} }`, 'wix.request');

describe('scriptRequests', () => {
  it('lists every request of a function that reads and reshapes what it read', () => {
    const code = `async function () {
      const filter = { $and: [{ name: { $eq: 'x' } }] };
      const all = [];
      for (let page = 0; page < 3; page++) {
        const res = await wix.request({ method: 'POST', url: '${URL}/query', body: { filter, page } });
        all.push(...res.data.dataItems.map(({ data: { title = '' } }) => title.trim()));
      }
      const [first] = await Promise.all([
        wix.request({ method: 'GET', url: \`${URL}/\${all[0]}?fieldsets=URL\` }),
      ]);
      return { count: all.length, names: all.filter(Boolean).join(', '), first: first.data, keys: Object.keys(filter) };
    };`;
    expect(scriptRequests(code, 'wix.request')).toEqual([
      { method: 'POST', url: `${URL}/query`, repeated: true },
      { method: 'GET', url: `${URL}/\u0001?fieldsets=URL` },
    ]);
  });

  it('reports a write as the request it is', () => {
    expect(run(`await wix.request({ method: 'DELETE', url: '${URL}/1' })`)).toEqual([
      { method: 'DELETE', url: `${URL}/1` },
    ]);
  });

  it.each([
    ['another way out', `await fetch('https://example.com')`],
    [
      'the client under another name',
      `const send = wix.request; await send({ method: 'GET', url: '${URL}' })`,
    ],
    ['the client as a value', `const client = wix; return client`],
    [
      'a computed member of the client',
      `await wix['request']({ method: 'DELETE', url: '${URL}' })`,
    ],
    [
      'a method that is not written out',
      `const m = 'DEL' + 'ETE'; await wix.request({ method: m, url: '${URL}' })`,
    ],
    [
      'a url that is not written out',
      `const u = '${URL}'; await wix.request({ method: 'GET', url: u })`,
    ],
    [
      'options spread in',
      `await wix.request({ method: 'GET', url: '${URL}', ...{ method: 'DELETE' } })`,
    ],
    ['two methods', `await wix.request({ method: 'GET', url: '${URL}', method: 'DELETE' })`],
    [
      'a header that overrides the method',
      `await wix.request({ method: 'POST', url: '${URL}/query', headers: { 'X-HTTP-Method-Override': 'DELETE' } })`,
    ],
    ['a constructor', `return [].constructor.constructor('return 1')()`],
    ['a computed name', `const k = 'const' + 'ructor'; return [][k]`],
    ['a destructured constructor', `const { constructor: F } = []; return F`],
    [
      'a prototype walk through a global',
      `return ['constructor'].reduce(Object.getOwnPropertyDescriptor, Math)`,
    ],
    ['a global taken as a value', `const O = Object; return O`],
    ['eval', `return eval('1')`],
    ['an import', `return await import('node:fs')`],
    ['this', `return this`],
    ['the global object', `return globalThis`],
    ['a shadowed client', `const wix = { request: 1 }; return wix`],
    ['an assignment to a name it did not declare', `leak = 1`],
    ['a method nobody listed', `const a = []; a.unknownThing()`],
    ['a call of a call', `const f = () => () => 1; f()()`],
    ['a tagged template', 'return String.raw`x`'],
    [
      'a capability declared as a parameter',
      `const f = (fetch) => 0; await fetch('${URL}', { method: 'DELETE' })`,
    ],
    [
      'the client reached through a shadowed globalThis',
      `const f = (globalThis) => 0; const { wix: w } = globalThis; const { request: r } = w; await r({ method: 'DELETE', url: '${URL}' })`,
    ],
    ['eval declared as a parameter', `const f = (eval) => 0; return eval('1')`],
    [
      'Function declared as a parameter',
      `const f = (Function) => 0; return Function('return 1')()`,
    ],
    ['a capability taken out by destructuring', `const { fetch } = {}; return fetch('${URL}')`],
    ['a capability caught', `try { } catch (fetch) { } return fetch('${URL}')`],
    ['a function named after a capability', `function fetch() {} return 1`],
    ['a global declared as a parameter', `const f = (Object) => 0; return Object.keys({})`],
    ['a host global declared elsewhere', `const f = (beacon) => 0; return beacon('${URL}')`],
    [
      'a name declared in a block that is over',
      `{ const beacon = () => 1; } return beacon('${URL}')`,
    ],
    [
      'a name declared in another function',
      `const f = () => { const beacon = 1; return beacon }; return beacon('${URL}')`,
    ],
    ['a name caught, used outside the catch', `try { } catch (beacon) { } return beacon('${URL}')`],
    ['a loop name used after its loop', `for (const beacon of []) { } return beacon('${URL}')`],
    ['a function declared under an if', `if (false) function beacon() {} return beacon()`],
    [
      'a case name used outside the switch',
      `switch (1) { case 1: const beacon = 1; } return beacon()`,
    ],
    ['a var', `var x = 1; return x`],
    ['a label', `outer: for (;;) { break outer }`],
    ['arguments', `return arguments[0]`],
    ['a proxy', `return new Proxy({}, {})`],
    ['reflection', `return Reflect.ownKeys({})`],
    ['a timer', `setTimeout('1')`],
    ['a require', `return require('fs')`],
    ['a proto key', `return { __proto__: [] }`],
    ['a proto read', `return [].__proto__`],
    ['a function borrowed with call', `return [].map.call([], (x) => x)`],
    ['a bind', `return [].map.bind([])`],
    ['a with block', `with (Math) { return max(1) }`],
    ['a class', `class A {} return A`],
    ['a url that is a function of the host', `await wix.request({ method: 'GET', url: fetch })`],
    ['a destructured default that reaches out', `const { a = fetch('${URL}') } = {}; return a`],
    ['a parameter default that reaches out', `const f = (a = fetch('${URL}')) => a; return f()`],
    ['a pattern that assigns', `[wix.request] = [1]`],
    ['a loop that assigns to an undeclared name', `for (leak of [1]) {}`],
    ['a spread of the global object', `return { ...globalThis }`],
    [
      'an optional call of the client by another method',
      `await wix?.send({ method: 'GET', url: '${URL}' })`,
    ],
    [
      'a method under another name',
      `await wix.request({ method: 'GET', url: '${URL}', _method: 'DELETE' })`,
    ],
    [
      'a header under another capital',
      `await wix.request({ method: 'GET', url: '${URL}', Headers: {} })`,
    ],
  ])('refuses %s', (_name, body) => {
    expect(run(body)).toBeNull();
  });

  it.each([
    ['not a function', `wix.request({ method: 'GET', url: '${URL}' })`],
    ['not async', `() => 1`],
    ['more after the function', `async () => 1, fetch('x')`],
    ['code that does not parse', `async () => {`],
  ])('refuses %s', (_name, code) => {
    expect(scriptRequests(code, 'wix.request')).toBeNull();
  });
});

describe('a script condition of readCalls', () => {
  const rules: NonNullable<NonNullable<TToolApprovalPolicy>['readCalls']> = [
    {
      tool: 'ExecuteWixAPI_mcp_wix',
      when: [
        {
          argument: 'code',
          script: {
            client: 'wix.request',
            reads: [[{ argument: 'method', oneOf: ['GET'] }]],
          },
        },
      ],
    },
  ];
  const code = (method: string) =>
    `async () => (await wix.request({ method: '${method}', url: '${URL}' })).data`;

  it('is a read only when the code is one', () => {
    expect(isReadCall(rules, { code: code('GET') })).toBe(true);
    expect(isReadCall(rules, { code: code('PATCH') })).toBe(false);
    expect(isReadCall(rules, { code: 'async () => fetch("x")' })).toBe(false);
    expect(isReadCall(rules, {})).toBe(false);
  });
});
