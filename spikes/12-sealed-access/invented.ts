/** Invented sites, one for each way real ones keep a person signed in, and one that no packet can carry. */
import { randomBytes } from "node:crypto";
import type { Site } from "./packet";

// Invented, for the invented sites: nobody's password.
export const PERSON = { email: "luca@example.com", password: "cavallo-batteria-42", name: "Luca Ferri" }; // gitleaks:allow
const token = () => randomBytes(20).toString("hex");

export function invented() {
	/** Every access a site has given, and to which site. */
	const given = new Map<string, { site: string; marks?: string; spent?: boolean; renewed?: string }>();
	const ended = new Set<string>();
	/** What was done on each site, by someone it knew. */
	const done: string[] = [];
	const keys = new Map<string, CryptoKey>();
	const nonces = new Set<string>();
	const issue = (site: string, more: object = {}) => {
		const t = token();
		given.set(t, { site, ...more });
		return t;
	};
	const good = (site: string, t?: string | null) => !!t && given.get(t)?.site === site && !ended.has(t);
	let port = 0;
	const at = (host: string) => `http://${host}.localhost:${port}`;

	const html = (title: string, body: string, script = "", cookie: string[] = [], status = 200) =>
		new Response(
			`<!doctype html><html lang="it"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>body{font:17px system-ui;margin:0;padding:16px}input,button{font:inherit;box-sizing:border-box;width:100%;padding:12px;margin:6px 0 16px}iframe{border:0;width:100%;height:420px}pre{white-space:pre-wrap;word-break:break-all}</style>${body}<img src="${at("tracker")}/p.gif" alt="" width="1" height="1">${script && `<script>${script}</script>`}</html>`,
			{ status, headers: [["content-type", "text/html; charset=utf-8"], ...cookie.map(c => ["set-cookie", c] as [string, string])] },
		);
	const form = (extra = "") => `<h1>Entra</h1><form method="post" action="/login"><label>Email <input name="email" type="email" autocomplete="off"></label><label>Password <input name="password" type="password"></label>${extra}<button>Accedi</button></form>`;
	const inside = (extra = "") => `<h1>Area riservata</h1><p>Ciao ${PERSON.name}.</p><button id="mark">Segna presenza</button><p id="said"></p>${extra}`;
	const MARK = `document.querySelector("#mark").onclick = async () => { const r = await (window.ask ?? fetch)("/mark", { method: "POST" }); document.querySelector("#said").textContent = r.ok ? "Presenza segnata" : "Non sei dentro" };`;
	const to = (path: string, cookie: string[] = []) => new Response(null, { status: 303, headers: [["location", path], ...cookie.map(c => ["set-cookie", c] as [string, string])] });

	/** A page that keeps its own token and shows the reserved area only if the server still likes it. */
	const app = (title: string, read: string) =>
		html(title, `<div id="page">Un momento…</div>`, `(async () => { const t = await (${read})(); window.ask = (u, o = {}) => fetch(u, { ...o, headers: { authorization: "Bearer " + t } });
const me = t && await ask("/api/me"); if (!me?.ok) return location.replace("/login");
document.title = "Area riservata"; document.querySelector("#page").innerHTML = ${JSON.stringify(inside(`<p><a href="/mostra">Il mio codice</a></p>`))}; ${MARK} })()`);
	const idbGet = `() => new Promise(done => { const open = indexedDB.open("accesso"); open.onupgradeneeded = () => open.result.createObjectStore("chiavi"); open.onsuccess = () => { const got = open.result.transaction("chiavi").objectStore("chiavi").get("io"); got.onsuccess = () => (open.result.close(), done(got.result)) } })`;
	const idbPut = `value => new Promise(done => { const open = indexedDB.open("accesso"); open.onupgradeneeded = () => open.result.createObjectStore("chiavi"); open.onsuccess = () => { const tx = open.result.transaction("chiavi", "readwrite"); tx.objectStore("chiavi").put(value, "io"); tx.oncomplete = () => (open.result.close(), done()) } })`;

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(r) {
			const url = new URL(r.url);
			const host = url.hostname.split(".")[0]!;
			const path = url.pathname;
			const cookies = Object.fromEntries((r.headers.get("cookie") ?? "").split("; ").filter(Boolean).map(c => [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)]));
			const bearer = r.headers.get("authorization")?.replace("Bearer ", "") ?? r.headers.get("x-access");
			const posted = r.method === "POST" && path === "/login" ? await r.formData() : null;
			const right = posted?.get("email") === PERSON.email && posted?.get("password") === PERSON.password;
			const mark = () => (done.push(host), new Response("ok"));
			const no = () => new Response("no", { status: 401 });
			const marks = () => [r.headers.get("user-agent"), r.headers.get("accept-language"), r.headers.get("sec-ch-ua")].join("\n");
			if (host === "tracker") return new Response("", { headers: { "set-cookie": `trk=${token()}; Max-Age=86400; Path=/; SameSite=None; Secure` } });

			// Four ways a page scrolls, in rows of many colours: by itself, in a box under a bar that stays, in a sheet over
			// the page, and with more at the end each time the end is near.
			if (["long", "inner", "sheet", "more"].includes(host)) {
				const rows = (n: number) => Array.from({ length: n }, (_, i) => `<p style="margin:0;padding:${14 + ((i * 7) % 23)}px;background:hsl(${(i * 47) % 360} 60% 75%)">riga ${i}</p>`).join("");
				const still = "<style>body{overflow:hidden;padding:0}</style>";
				const body = {
					long: rows(60),
					inner: `${still}<header style="height:60px;background:#222"></header><main style="height:calc(100vh - 60px);overflow:auto">${rows(60)}</main>`,
					sheet: `${still}${rows(60)}<div style="position:fixed;inset:120px 0 0;overflow:auto;background:#fff">${rows(60)}</div>`,
					more: rows(30),
				}[host]!;
				return html("Righe", body, host === "more" ? `addEventListener("scroll", () => { if (innerHeight + scrollY > document.body.scrollHeight - 300 && document.querySelectorAll("p").length < 200) document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(rows(20))}) })` : "");
			}
			// Somewhere else to go.
			if (host === "arrived") return html("Arrivato", "<p>eccomi</p>");
			// An app of the weight of the big real ones: once someone is in, its one page holds 700 MB. "greedy" never stops.
			if (host === "heavy" || host === "heavier" || host === "greedy") {
				const grow = `window.held = []; const more = () => { held.push(new Uint8Array(10 << 20).fill(1)); if (held.length < ${host === "greedy" ? 600 : 70}) setTimeout(more) }; more();`;
				const known = good(host, cookies.sid);
				if (posted && right) return to("/", [`sid=${issue(host)}; Path=/; HttpOnly; Max-Age=2592000`]);
				if (path === "/login") return html("Accedi", form(), host === "greedy" ? grow : "");
				if (path === "/mark") return known ? mark() : no();
				return known ? html("Area riservata", inside(), `${MARK}\n${grow}`) : to("/login");
			}
			// A cookie that lasts as long as the browser, one that lasts a month, two with a prefix, one bound to the browser.
			const jar: Record<string, { names: string[]; attributes: string }> = {
				session: { names: ["sid"], attributes: "Path=/; HttpOnly" },
				persistent: { names: ["sid"], attributes: "Path=/; HttpOnly; Max-Age=2592000" },
				prefixed: { names: ["__Host-sid", "__Secure-device"], attributes: "Path=/; HttpOnly; Secure; SameSite=Lax" },
				marks: { names: ["sid"], attributes: "Path=/; HttpOnly; Max-Age=2592000" },
			};
			const c = jar[host];
			if (c) {
				const known = c.names.every(n => good(host, cookies[n])) && (host !== "marks" || given.get(cookies.sid!)?.marks === marks());
				if (posted && right) return to("/", c.names.map(n => `${n}=${issue(host, { marks: marks() })}; ${c.attributes}`));
				if (path === "/mark") return known ? mark() : no();
				if (path === "/login") return html("Accedi", form());
				if (!known) return to("/login");
				if (path === "/mostra") return html("Il mio codice", `<p>Codice di accesso: <b>${cookies[c.names[0]!]}</b></p><label>Ripeti <input value="${cookies[c.names[0]!]}"></label><p><a href="/">Indietro</a></p>`);
				return html("Area riservata", inside(`<p><a href="/mostra">Il mio codice</a></p>`), MARK);
			}
			// The token is renewed at each visit, and an old one shown again ends the whole sign-in.
			if (host === "rotating") {
				if (posted && right) return to("/", [`rt=${issue(host)}; Path=/; HttpOnly; Max-Age=2592000`]);
				if (path === "/login") return html("Accedi", form());
				const it = good(host, cookies.rt) ? given.get(cookies.rt!)! : null;
				if (!it) return to("/login");
				if (it.spent) {
					for (let t: string | undefined = cookies.rt; t; t = given.get(t)?.renewed) ended.add(t);
					return to("/login");
				}
				if (path === "/mark") return mark();
				if (path !== "/") return new Response("", { status: 404 });
				it.spent = true;
				it.renewed = issue(host);
				return html("Area riservata", inside(), MARK, [`rt=${it.renewed}; Path=/; HttpOnly; Max-Age=2592000`]);
			}
			// A token in local storage, or in IndexedDB.
			if (host === "local" || host === "indexeddb") {
				if (posted && right) {
					const t = issue(host);
					return html("Un momento", "", host === "local" ? `localStorage.setItem("auth", ${JSON.stringify(JSON.stringify({ token: t, user: PERSON.name }))}); location.replace("/")` : `(${idbPut})({ accessToken: ${JSON.stringify(t)}, since: new Date() }).then(() => location.replace("/"))`);
				}
				if (path === "/login") return html("Accedi", form());
				if (path === "/api/me") return good(host, bearer) ? new Response("ok") : no();
				if (path === "/mark") return good(host, bearer) ? mark() : no();
				if (path === "/mostra") return html("Il mio codice", `<pre id="all"></pre><p><a href="/">Indietro</a></p>`, host === "local" ? `all.textContent = localStorage.auth` : `(${idbGet})().then(v => all.textContent = v.accessToken)`);
				return app(host, host === "local" ? `() => JSON.parse(localStorage.getItem("auth"))?.token` : `async () => (await (${idbGet})())?.accessToken`);
			}
			// A service worker adds the token to every request, the page itself included.
			if (host === "worker") {
				if (path === "/sw.js")
					return new Response(`const get = ${idbGet}; addEventListener("install", () => skipWaiting()); addEventListener("activate", e => e.waitUntil(clients.claim()));
addEventListener("fetch", e => { if (new URL(e.request.url).origin === location.origin) e.respondWith(get().then(t => t ? fetch(e.request.url, { method: e.request.method, headers: { "x-access": t } }) : fetch(e.request))) })`, { headers: { "content-type": "text/javascript" } });
				if (posted && right) return html("Un momento", "", `(async () => { await (${idbPut})(${JSON.stringify(issue(host))}); await navigator.serviceWorker.register("/sw.js"); await navigator.serviceWorker.ready; if (!navigator.serviceWorker.controller) await new Promise(done => navigator.serviceWorker.addEventListener("controllerchange", done)); location.replace("/") })()`);
				if (path === "/login") return html("Accedi", form());
				if (!good(host, r.headers.get("x-access"))) return path === "/mark" ? no() : to("/login");
				return path === "/mark" ? mark() : html("Area riservata", inside(), MARK);
			}
			// The sign-in lives in a frame of another domain, in a cookie partitioned under the site that holds the frame.
			if (host === "embed") return html("Accedi", `<iframe src="${at("widget")}/frame" title="Accesso"></iframe>`, `addEventListener("message", e => document.title = e.data === "in" ? "Area riservata" : "Accedi")`);
			if (host === "widget") {
				const known = good(host, cookies["__Host-w"]);
				if (posted && right) return to("/frame", [`__Host-w=${issue(host)}; Path=/; Secure; HttpOnly; SameSite=None; Partitioned; Max-Age=2592000`]);
				if (path === "/mark") return known ? (done.push("embed"), new Response("ok")) : no();
				// Fields at fixed places: the check of the page touches them in the picture, as a finger does.
				const fields = `<style>form>*{position:absolute;left:16px;width:300px;height:48px;margin:0}</style><form method="post" action="/login"><input name="email" type="email" aria-label="Email" style="top:16px"><input name="password" type="password" aria-label="Password" style="top:80px"><button style="top:144px">Accedi</button></form>`;
				return html("Accesso", known ? inside() : fields, `parent.postMessage("${known ? "in" : "out"}", "*");${known ? MARK : ""}`);
			}
			// The sign-in is through another domain, and the site's own session is good for one opening of its page.
			if (host === "shop") {
				if (path === "/callback") {
					const code = url.searchParams.get("code");
					if (!good("code", code)) return to("/");
					ended.add(code!);
					return to("/", [`s=${issue(host)}; Path=/; HttpOnly`]);
				}
				const it = good(host, cookies.s) ? given.get(cookies.s!)! : null;
				if (path === "/mark") return it ? mark() : no();
				if (!it || it.spent) return to(`${at("id")}/authorize?back=${encodeURIComponent(`${at("shop")}/callback`)}`);
				it.spent = true;
				return html("Area riservata", inside(), MARK);
			}
			if (host === "id") {
				const back = url.searchParams.get("back") ?? String(posted?.get("back") ?? `${at("shop")}/callback`);
				const go = (more: string[] = []) => to(`${back}?code=${issue("code")}`, more);
				if (posted && right) return go([`idp=${issue(host)}; Path=/; HttpOnly; Max-Age=2592000`]);
				return good(host, cookies.idp) ? go() : html("Accedi", form(`<input type="hidden" name="back" value="${back}">`));
			}
			// A key that cannot be taken out of the browser signs what the server asks: no packet can carry it.
			if (host === "bound") {
				if (posted && right) {
					const ticket = issue("ticket");
					return html("Un momento", "", `(async () => { const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
await (${idbPut})(k.privateKey); const device = crypto.randomUUID(); localStorage.setItem("device", device);
await fetch("/key", { method: "POST", body: JSON.stringify({ device, ticket: ${JSON.stringify(ticket)}, key: await crypto.subtle.exportKey("jwk", k.publicKey) }) }); location.replace("/") })()`);
				}
				if (path === "/login") return html("Accedi", form());
				if (path === "/key") {
					const sent: any = await r.json();
					if (!good("ticket", sent.ticket)) return no();
					ended.add(sent.ticket);
					keys.set(sent.device, await crypto.subtle.importKey("jwk", sent.key, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]));
					return new Response("ok");
				}
				if (path === "/nonce") {
					const n = token();
					nonces.add(n);
					return new Response(n);
				}
				const [device, nonce, signature] = (r.headers.get("x-proof") ?? "").split(".");
				const key = device ? keys.get(device) : undefined;
				const known = !!key && nonces.delete(nonce!) && (await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(signature!, "base64"), Buffer.from(nonce!)));
				if (path === "/api/me") return known ? new Response("ok") : no();
				if (path === "/mark") return known ? mark() : no();
				return html("bound", `<div id="page">Un momento…</div>`, `(async () => { const key = await (${idbGet})();
window.ask = async (u, o = {}) => { const n = await (await fetch("/nonce")).text(); const s = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(n)); return fetch(u, { ...o, headers: { "x-proof": localStorage.device + "." + n + "." + btoa(String.fromCharCode(...new Uint8Array(s))) } }) };
if (!key || !(await ask("/api/me")).ok) return location.replace("/login");
document.title = "Area riservata"; document.querySelector("#page").innerHTML = ${JSON.stringify(inside())}; ${MARK} })()`);
			}
			return new Response("no such site", { status: 404 });
		},
	});
	port = server.port!;
	const site = (id: string, name: string, more: string[] = []): Site => ({ id, name, url: `${at(id)}/`, domains: [id, ...more].map(h => `${h}.localhost`) });
	const sites: Site[] = [
		site("session", "Cookie di sessione"),
		site("persistent", "Cookie che dura"),
		site("prefixed", "Cookie con prefisso"),
		site("embed", "Cookie partizionato"),
		site("local", "Archivio locale"),
		site("indexeddb", "IndexedDB"),
		site("worker", "Service worker"),
		site("marks", "Legato al browser"),
		site("rotating", "Rinnovato a ogni visita"),
		site("shop", "Accesso da un altro dominio"),
		site("bound", "Chiave che non esce"),
		site("heavy", "Pesante"),
		site("heavier", "Pesante, il secondo"),
		site("greedy", "Senza fondo"),
		site("long", "Lunga"),
		site("inner", "Riquadro interno"),
		site("sheet", "Foglio sopra"),
		site("more", "Senza fine"),
	];
	/** As a site does from "sign out everywhere". */
	const signOut = (id: string) => given.forEach((it, t) => it.site === id && ended.add(t));
	return { sites, done, signOut, site: (id: string) => sites.find(s => s.id === id)!, at, stop: () => server.stop(true) };
}
