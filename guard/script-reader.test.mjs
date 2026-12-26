// What the guard sees a script do to a page, where scripts run at all (a money or message page takes none,
// `mcp-shim.test.mjs`). The first table is the shapes voices really write (with invented data) and what the reader
// cannot follow, which runs; the second is every plain way to act or send, which is refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readScript } from "./script-reader.mjs";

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
  ["a GET to another site", "() => fetch('https://other.example.test/x')"],
  ["an address built while running", "(path) => fetch(path)"],
  ["a method the guard does not list", "() => document.querySelector('video').canPlayType('video/mp4')"],
  ["a swap of its own values", "() => { let a = 1, b = 2; [a, b] = [b, a]; return [a, b] }"],
  ["a regex after `for await`", "async () => { for await (const a of [1]) /'/.test('a'); return document.title }"],
  ["a method called like a keyword", "() => Symbol.for('a') / 1"],
  ["data with a method and a body and no request", "() => ({ method: 'POST', body: document.body.innerText })"],
  ["a part of the address rewritten as text", "() => [location.href.replace(/^https?:/, ''), location.pathname.replace('/', ''), window.location.search.replace('?', '')]"],
  ["a copy of the page tidied before it is read", "() => { const copy = document.body.cloneNode(true); copy.querySelectorAll('script, style').forEach(e => e.remove()); return copy.innerText }"],
  ["a state copied into its own object", "() => [...document.querySelectorAll('details')].map(details => { const r = Object.create(null); r.open = details.open; return r })"],
  ["an object named first and made later", "() => { let r; r = {}; r.open = document.querySelector('details').open; return r }"],
  // Not followed: it runs, and the docs say so.
  ["a name built while running", "() => document.querySelector('button')['cli' + 'ck']()"],
  ["a page function", "() => window.app.checkout()"],
  ["what it cannot read", "() => { <!--\n return 1 }"],
];

const WRITES = [
  ["a click", "() => document.querySelector('button').click()"],
  ["an optional click", "() => document.querySelector('button')?.click?.()"],
  ["a click by a literal key", "() => document.querySelector('button')['click']()"],
  ["a click bound and passed on", "() => { const b = document.querySelector('button'); return Promise.resolve().then(b.click.bind(b)) }"],
  ["a click taken out by destructuring", "() => { const {click} = document.querySelector('button'); return click.call(document.querySelector('button')) }"],
  ["a submit", "() => document.forms[0].submit()"],
  ["a request submit", "() => document.querySelector('form').requestSubmit()"],
  ["a dispatched event", "() => document.querySelector('button').dispatchEvent(new MouseEvent('click'))"],
  ["a POST", "() => fetch('/pay', {method: 'POST'})"],
  ["a DELETE through options named apart", "() => { const o = {method: 'DELETE'}; return fetch('/x', o) }"],
  ["options changed after they were written", "() => { const o = {headers:{}}; o.method = 'POST'; return fetch('/x', o) }"],
  ["options rebound by destructuring", "() => { let o = {}; [o] = [{method:'POST', body:'a'}]; return fetch('/x', o) }"],
  ["a body", "() => fetch('/x', {body: 'a'})"],
  ["a Request object", "() => fetch(new Request('/x', {method:'PUT'}))"],
  ["XMLHttpRequest", "() => { const x = new XMLHttpRequest(); x.open('POST', '/x'); x.send() }"],
  ["a beacon", "() => navigator.sendBeacon('/x', 'a')"],
  ["an image that sends", "() => { new Image().src = 'https://other.example.test/x' }"],
  ["a value written", "() => { document.querySelector('input').value = 'a' }"],
  ["a value added to", "() => { document.querySelector('textarea').value += 'a' }"],
  ["innerHTML written", "() => { document.body.innerHTML = '<img src=x>' }"],
  ["a property of an element written through an array", "() => { const a = document.querySelectorAll('input'); a[0].value = 'x' }"],
  ["a name rebound to an element and written", "() => { let o = {}; o = document.querySelector('input'); o.value = 'x' }"],
  ["a name rebound by destructuring and written", "(el) => { let o = {}; [o] = [el]; o.value = 'x' }"],
  ["a name rebound by for-of and written", "() => { let o = {}; for (o of [document]) o.title = 'x' }"],
  ["a parameter written", "() => document.querySelectorAll('input').forEach(e => e.checked = true)"],
  ["a destructured write", "() => { [document.title] = ['x'] }"],
  ["a title counted up", "() => { document.title++ }"],
  ["a cookie", "() => { document.cookie = 'a=1' }"],
  ["a navigation by location", "() => { location.href = '/logout' }"],
  ["a navigation by assignment", "() => { window.location = '/logout' }"],
  ["a navigation by assign", "() => location.assign('/logout')"],
  ["location passed on", "() => { const l = location; l.replace('/x') }"],
  ["location taken apart", "() => { const {location: l} = window; l.replace('/x') }"],
  ["storage taken apart", "() => { const {localStorage: s} = window; s.clear() }"],
  ["a bare location write", "() => { location = '/x' }"],
  ["history", "() => history.back()"],
  ["a new window", "() => window.open('https://other.example.test')"],
  ["a window handed on", "(url) => Promise.resolve(url).then(document.defaultView.open)"],
  ["a bare open", "() => open('/x')"],
  ["storage written", "() => localStorage.setItem('a', 'b')"],
  ["storage cleared through a name", "() => { const s = localStorage; s.clear() }"],
  ["a node removed", "() => document.querySelector('.banner').remove()"],
  ["a node added to the page", "() => { const k = document.createElement('button'); document.body.append(k) }"],
  ["a class added", "() => document.body.classList.add('x')"],
  ["a style written", "() => { document.body.style.display = 'none' }"],
  ["a style rule", "() => document.styleSheets[0].insertRule('a{}')"],
  ["a property deleted", "() => { delete window.session }"],
  ["a message to the parent", "() => window.parent.postMessage('x', '*')"],
  ["a write after a regex in a loop", "async () => { for await (const a of [1]) /'/.test('a'); document.title = 'x'; //'\n }"],
];

for (const [name, source] of READS) {
  test(`runs: ${name}`, () => {
    const got = readScript(source);
    assert.equal(got.ok, true, got.why);
  });
}

for (const [name, source] of WRITES) {
  test(`refused: ${name}`, () => {
    const got = readScript(source);
    assert.equal(got.ok, false, source);
    assert.ok(got.why.length > 0);
  });
}

test("what is no script at all is refused, never thrown", () => {
  for (const source of [undefined, 5, "x".repeat(60_000)]) assert.equal(readScript(source).ok, false);
});
