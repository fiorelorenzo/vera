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
      { method: 'POST', url: `${URL}/query` },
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
  const rules: NonNullable<TToolApprovalPolicy['readCalls']> = [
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
        { argument: 'hasMutations', absent: true },
      ],
    },
  ];
  const code = (method: string) =>
    `async () => (await wix.request({ method: '${method}', url: '${URL}' })).data`;

  it('is a read only when the code is one and nothing says it writes', () => {
    expect(isReadCall(rules, { code: code('GET') })).toBe(true);
    expect(isReadCall(rules, { code: code('GET'), hasMutations: false })).toBe(true);
    expect(isReadCall(rules, { code: code('GET'), hasMutations: true })).toBe(false);
    expect(isReadCall(rules, { code: code('PATCH') })).toBe(false);
    expect(isReadCall(rules, { code: 'async () => fetch("x")' })).toBe(false);
    expect(isReadCall(rules, {})).toBe(false);
  });
});
