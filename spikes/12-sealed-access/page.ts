/**
 * The page a person opens from their phone or computer to connect their sites. `bun page.ts`, then the address it writes
 * in a file. The address holds a random code, new at each start, and nothing that is typed is kept or written down: of an address, such
 * as a pasted sign-in link, the record holds the origin only.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { attempt, checkImage, LIMIT, MORE, OutOfMemory, room, tidy } from "./box";
import { type Connected, signIn } from "./connect";
import { daily } from "./daily";
import { listed } from "./list";
import { ours } from "./packet";
import { screen } from "./relay";
import { VIEW, type View } from "./space";
import { Vault } from "./vault";
import { removeAll } from "./wipe";

const PERSON = "person";
/** A browser that is already gone cannot be closed any better. */
const let_go = (e: Error) => record(`closing a browser: ${e.message}`);
const PORT = Number(process.env.VERA_SEALED_PORT ?? 8812);
const vault = new Vault();
// The optional ones last, whatever the order of the file.
const sites = listed().toSorted((a, b) => Number(!!a.optional) - Number(!!b.optional));
const other = vault.page();
if (other) {
	console.error(`The page already runs (process ${other}): stop it first.`);
	process.exit(1);
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(0));
// The last net: the page stays up and says what it let through. The checks fail on these words.
for (const kind of ["uncaughtException", "unhandledRejection"]) process.on(kind, (e: Error) => record(`an error nobody caught: ${e.message}`));
// Better now than at the first sign-in.
checkImage();
await tidy(vault);
const code = Buffer.from(randomBytes(18).toString("base64url"));

type Signing = Awaited<ReturnType<typeof signIn>> & { view: View; screen: ReturnType<typeof screen>; where: { at: string } };
type Phase =
	| { at: "idle" }
	/** The person is done: the address still shows how the sites are doing and removes everything, and nothing else. */
	| { at: "closed" }
	| { at: "opening"; site: string }
	| { at: "checking"; site: string; signing?: Signing }
	| { at: "signing"; site: string; signing: Signing; stayed?: boolean }
	| { at: "confirm"; site: string; connected: Connected };
let phase: Phase = { at: "idle" };
let message = "";
/** When the person last did something. A page left open somewhere does nothing by itself. */
let acted = Date.now();
const watching = new Set<ServerWebSocket<undefined>>();
/** What happened and when, for whoever has to find out why. Never more of an address than its origin. */
const record = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${line.replace(/(https?:\/\/[^\s\/?#"']+)[^\s"']*/g, "$1")}`);
let since = Date.now();
/** Where there is nothing to watch nobody stays connected. */
const become = (next: Phase) => {
	const site = "site" in next ? next.site : "site" in phase ? phase.site : "";
	if (next.at !== phase.at) record(`${site}${site && ": "}${next.at}, after ${((Date.now() - since) / 1000).toFixed(1)} s of ${phase.at}`), (since = Date.now());
	phase = next;
	if (next.at === "idle" || next.at === "closed" || next.at === "confirm") for (const w of watching) w.close();
};

const PARTS: Record<string, string> = { cookies: "cookie", local: "archivio locale", idb: "IndexedDB", workers: "service worker" };
const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const kept = (site: string) => {
	const meta = vault.meta(PERSON, site);
	if (!meta?.connected) return meta?.keepAll ? { connected: false, text: "Da ricollegare: terrò tutto.", checks: [] } : null;
	const what = meta.folder ? "cartella propria" : `pacchetto con ${meta.parts.map(p => PARTS[p]).join(", ")}${meta.via ? ", anche del servizio di accesso" : ", solo di questo sito"}`;
	const out = meta.checks.findLast(c => c.at > meta.connected)?.in === false;
	return { connected: true, text: `Collegato il ${new Date(meta.connected).toLocaleDateString("it-IT")}: ${what}, ${size(meta.bytes)}.${out ? " Il sito ti ha disconnesso: non lo controllo più." : ""}`, checks: meta.checks.slice(-10).map(c => ({ when: new Date(c.at).toLocaleDateString("it-IT", { day: "numeric", month: "numeric" }), in: c.in })) };
};
/** The host the sign-in is on, when it is not the site's: what is typed there would be kept too. */
const elsewhere = () => {
	if (phase.at !== "signing") return "";
	const { site, signing } = phase;
	const host = URL.parse(signing.where.at)?.hostname;
	return host && !ours(sites.find(s => s.id === site)!, host) ? host : "";
};
const state = () => ({ phase: phase.at, site: "site" in phase ? phase.site : "", elsewhere: elsewhere(), at: phase.at === "signing" ? phase.signing.where.at : "", message, stayed: phase.at === "signing" && !!phase.stayed, sites: sites.map(s => ({ id: s.id, name: s.name, optional: !!s.optional, warning: s.warning ?? "", kept: kept(s.id) })) });

/** Sites whose page did not fit: their next sign-in gets more room from the start. */
const heavy = new Set<string>();
const NO_ROOM = "La pagina ha finito la memoria.";

/** The longest a step may take, in seconds, before the person is told and it is given up. */
const LONGEST = { opening: 90, checking: 360 };
let going: AbortController | undefined;

/** Ends whatever is under way, closes its browsers and says what happened. The next attempt starts from nothing. */
const giveUp = async (why: string) => {
	const was = phase;
	going?.abort();
	become({ at: "idle" });
	message = why;
	const signing = was.at === "signing" || was.at === "checking" ? was.signing : undefined;
	await signing?.screen.stop().catch(let_go);
	await signing?.cancel().catch(let_go);
};

/** A step that takes long runs by itself; the page asks how it goes. */
const run = (site: string, at: keyof typeof LONGEST, step: (given: AbortSignal) => Promise<void>) => {
	const mine = (going = new AbortController());
	const late = setTimeout(() => {
		record(`${site}: failed, still ${at} after ${LONGEST[at]} s`);
		void giveUp(at === "opening" ? `La pagina non si è aperta in ${LONGEST[at]} secondi: ho chiuso tutto. Riprova.` : `Il controllo non è finito in ${LONGEST[at] / 60} minuti: ho chiuso tutto. Riprova.`);
	}, LONGEST[at] * 1000);
	void room
		.run(heavy.has(site) ? MORE : LIMIT, () => attempt.run(mine.signal, () => step(mine.signal)))
		.catch(e => {
			if (mine.signal.aborted) return;
			// Only what the program says: it never holds what was typed or what a site gave.
			record(`${site}: failed while ${at}: ${(e as Error).message}`);
			if (e instanceof OutOfMemory) {
				// What was signed in to is gone with the browser: it cannot be tried again without the person.
				const first = !heavy.has(site);
				heavy.add(site);
				return giveUp(`${NO_ROOM} ${first && at === "checking" ? "Accedi di nuovo: questa volta avrà più spazio." : "Non basta nemmeno lo spazio che posso darle."}`);
			}
			return giveUp(`Non è andata: ${/did not open/.test((e as Error).message) ? "il sito non ha risposto" : "il browser non ha risposto"}. Ho chiuso tutto: riprova.`);
		})
		.finally(() => clearTimeout(late));
};

const open = (id: string) => {
	const site = sites.find(s => s.id === id);
	if (!site || phase.at !== "idle") return;
	become({ at: "opening", site: id });
	message = "";
	run(id, "opening", async given => {
		const view = { ...VIEW };
		const where = { at: "" };
		const signing = await signIn(vault, PERSON, site, view, at => ((where.at = at), phase.at !== "checking" && record(`${id}: the page is at ${at}`)));
		if (given.aborted) return signing.cancel();
		const made: Signing = { ...signing, view, where, screen: screen(signing.box.cdp, signing.page, view) };
		for (const w of watching) made.screen.watch(w);
		become({ at: "signing", site: id, signing: made });
		void signing.box.cdp.ended
			.then(why => {
				if (phase.at !== "signing" || phase.signing !== made) return;
				record(`${id}: failed while signing: ${why.message}`);
				if (!(why instanceof OutOfMemory)) return giveUp("Il browser si è chiuso mentre entravi. Accedi di nuovo.");
				heavy.add(id);
				return giveUp(`${NO_ROOM} Accedi di nuovo: questa volta avrà più spazio.`);
			})
			.catch(let_go);
	});
};

const done = () => {
	if (phase.at !== "signing") return;
	const { signing, site, stayed } = phase;
	become({ at: "checking", site, signing });
	message = "";
	run(site, "checking", async given => {
		await signing.screen.stop();
		// Pressed again after "I see what a stranger sees": their eyes will judge the picture.
		const got = await signing.finish({ anyway: stayed });
		if (given.aborted) return;
		if ("stay" in got) {
			// They go on where they were: a new view of the same browser, the old one is done with.
			signing.screen = screen(signing.box.cdp, signing.page, signing.view);
			for (const w of watching) signing.screen.watch(w);
			message = got.stay === "refused" ? `Il sito ha rifiutato la pagina (${got.status}). Puoi riprovare o annullare.` : "Vedo la stessa pagina che vede uno sconosciuto. Finisci di entrare e premi di nuovo «Sono dentro».";
			become({ at: "signing", site, signing, stayed: got.stay === "stranger" });
		} else judged(site, got);
	});
};
const judged = (site: string, got: Connected) => {
	record(`${site}: ${got.how}, ${got.signed ? "signed in" : "not signed in"}`);
	if (got.picture) become({ at: "confirm", site, connected: got });
	else {
		become({ at: "idle" });
		message = got.how === "lost" ? "Il controllo ha chiuso l'accesso. Accedi di nuovo: terrò tutto." : "Questo sito non resta collegato con quello che si può conservare. Servirà il tuo computer.";
	}
};

const confirm = (yes: boolean) => {
	if (phase.at !== "confirm") return;
	const { site, connected } = phase;
	if (yes) {
		become({ at: "idle" });
		message = "Collegato.";
		return;
	}
	become({ at: "checking", site });
	run(site, "checking", async given => {
		const more = await connected.more();
		if (given.aborted) return;
		if (more) return judged(site, more);
		vault.remove(PERSON, site);
		judged(site, { ...connected, how: "folder", picture: undefined });
	});
};

const cancel = async () => {
	if (phase.at === "idle" || phase.at === "closed") return;
	// What was sealed and then not confirmed is not kept.
	if (phase.at === "confirm") vault.remove(PERSON, phase.site);
	// Sealed during the check that is being given up: not confirmed either.
	if (phase.at === "checking" && Date.parse(vault.meta(PERSON, phase.site)?.connected || "0") >= since) vault.remove(PERSON, phase.site);
	await giveUp("Annullato.");
};

// A sign-in left open holds a browser and keeps the others waiting. The repeat check runs while the program does.
setInterval(() => {
	if (Date.now() - acted > 20 * 60_000) void cancel().catch(let_go);
}, 60_000);
const repeat = async () => {
	if (phase.at !== "idle" && phase.at !== "closed") return;
	await daily(vault, sites).catch(e => console.error((e as Error).message));
};
setInterval(repeat, 3600_000);

const html = Bun.file(join(import.meta.dir, "page.html"));
const address = join(vault.home, "page.address");
/** The page holds nothing from elsewhere, and its address is never passed on. */
const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src blob: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" };

/**
 * A browser says which page a request comes from. It must be a page of the host it was sent to, as the proxy on the way
 * passes it; what changes something, and the screen, must say it.
 */
const fromElsewhere = (r: Request, must: boolean) => {
	const origin = r.headers.get("origin");
	if (!origin) return must;
	const from = URL.parse(origin);
	const host = (r.headers.get("x-forwarded-host") ?? r.headers.get("host") ?? "").split(",")[0]!.trim();
	return !from || URL.parse(`${from.protocol}//${host}`)?.host !== from.host;
};

const server = Bun.serve({
	hostname: "127.0.0.1",
	port: PORT,
	async fetch(r, server) {
		const [, first = "", ...rest] = new URL(r.url).pathname.split("/");
		const given = Buffer.from(first);
		if (given.length !== code.length || !timingSafeEqual(given, code)) return new Response("Not found", { status: 404 });
		// Without the slash the addresses inside the page would lead elsewhere.
		if (!rest.length) return new Response(null, { status: 302, headers: { location: `${first}/` } });
		const path = rest.join("/");
		if (fromElsewhere(r, r.method !== "GET" || path === "screen")) return new Response("Forbidden", { status: 403 });
		if (path === "screen") {
			// One screen, and only while there is something on it.
			if (watching.size || phase.at === "idle" || phase.at === "closed" || phase.at === "confirm") return new Response("busy", { status: 409 });
			return server.upgrade(r, { data: undefined }) ? undefined : new Response("no", { status: 400 });
		}
		if (path === "") return new Response(html, { headers: { ...headers, "content-type": "text/html; charset=utf-8" } });
		if (path === "api/state") return Response.json(state(), { headers });
		if (path === "api/picture") return phase.at === "confirm" ? new Response(new Uint8Array(phase.connected.picture!), { headers: { ...headers, "content-type": "image/jpeg" } }) : new Response("Not found", { status: 404 });
		if (r.method !== "POST") return new Response("Not found", { status: 404 });
		acted = Date.now();
		const body: any = await r.json().catch(() => ({}));
		if (path === "api/open") open(String(body.site));
		else if (path === "api/done") done();
		else if (path === "api/confirm") confirm(!!body.yes);
		else if (path === "api/cancel") await cancel();
		else if (path === "api/finish") {
			// No more sign-ins and no more screens from this address. The repeat check goes on.
			await cancel();
			if (phase.at === "idle") become({ at: "closed" }), (message = "");
		} else if (path === "api/wipe") {
			await cancel();
			const left = removeAll(vault);
			setTimeout(() => process.exit(left.length ? 1 : 0), 500);
			return Response.json({ left }, { headers });
		} else return new Response("Not found", { status: 404 });
		return Response.json(state(), { headers });
	},
	websocket: {
		// The page says it is there every ten seconds: a lost connection gives its place back soon.
		idleTimeout: 30,
		open(w) {
			// Two may have asked at once: the second is sent away.
			if (watching.size) return void w.close();
			watching.add(w);
			if (phase.at === "signing") phase.signing.screen.watch(w);
		},
		message(w, raw) {
			if (!watching.has(w)) return;
			const text = String(raw);
			if (text.startsWith('{"type":"ping"')) return void w.send(JSON.stringify({ type: "pong" }));
			// "got" is the page saying by itself that a picture arrived.
			if (!text.startsWith('{"type":"got"')) acted = Date.now();
			if (phase.at === "signing") phase.signing.screen.message(text);
		},
		close(w) {
			if (watching.delete(w) && phase.at === "signing") phase.signing.screen.unwatch(w);
		},
	},
});
// Written once the port is ours, so that a start that fails touches nothing.
vault.write(join(vault.home, "page.pid"), String(process.pid));
vault.write(address, `http://127.0.0.1:${server.port}/${code}/\n`);
console.log(`The page is open. Its address is in ${address}`);
void repeat();
