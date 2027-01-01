/** Pages of the browser, and what a space of it holds: read out, put into a fresh one. */
import { join } from "node:path";
import { type Cdp, Left, Unanswered } from "./box";
import type { Cookie, Look, State } from "./packet";

export type View = { width: number; height: number };
export const VIEW: View = { width: 390, height: 700 };
const store = (await Bun.file(join(import.meta.dir, "store.js")).text()).replace(/^\/\/.*\n/, "").trim();

/** A space is like a new browser: nothing from the others, nothing written to disk. */
export const newSpace = async (cdp: Cdp): Promise<string> => (await cdp.send("Target.createBrowserContext", { disposeOnDetach: true })).browserContextId;

export class Page {
	#busy = new Set<string>();
	#moved = 0;
	#status = 200;
	#off: () => void = () => {};
	private constructor(readonly cdp: Cdp, readonly target: string, readonly session: string) {}
	send(method: string, params: object = {}, longest?: number) {
		return this.cdp.send(method, params, this.session, longest);
	}
	/** `context` empty is the browser's own, the one that is written to its folder. */
	static async open(cdp: Cdp, context = "", view = VIEW) {
		const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", ...(context && { browserContextId: context }) });
		return Page.attach(cdp, targetId, view);
	}
	static async attach(cdp: Cdp, target: string, view = VIEW) {
		const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target, flatten: true });
		const page = new Page(cdp, target, sessionId);
		page.#off = cdp.listen((method, p, session) => {
			if (session !== sessionId) return;
			if (method === "Network.requestWillBeSent" && !/^(WebSocket|EventSource|Ping)$/.test(p.type)) page.#busy.add(p.requestId), (page.#moved = Date.now());
			if (method === "Network.loadingFinished" || method === "Network.loadingFailed") page.#busy.delete(p.requestId), (page.#moved = Date.now());
			if (method === "Network.responseReceived" && p.type === "Document" && p.frameId === target) page.#status = p.response.status;
		});
		await Promise.all([page.send("Page.enable"), page.send("Network.enable"), page.send("Emulation.setFocusEmulationEnabled", { enabled: true }), page.size(view)]);
		return page;
	}
	/** The same in every space: a site may remember the browser it was signed in from. */
	size(view: View) {
		return this.send("Emulation.setDeviceMetricsOverride", { ...view, deviceScaleFactor: 2, mobile: false });
	}
	/** Reads a value. What has to be waited for in the page goes through `later`: such a question is the one that gets lost. */
	async run(expression: string, longest?: number, awaitPromise = false): Promise<any> {
		const { result, exceptionDetails } = await this.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true }, longest);
		if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
		return result.value;
	}
	later(expression: string, longest?: number) {
		return this.run(expression, longest, true);
	}
	/**
	 * Until nothing has loaded and nothing written has changed for a moment, and never for long: an app of one page shows
	 * who is signed in only after asking its server.
	 */
	async settle() {
		const end = Date.now() + 15_000;
		let shown = "", same = Date.now();
		this.#moved = Date.now();
		while (Date.now() < end) {
			await Bun.sleep(100);
			const now = await this.run(`document.readyState + location.href + document.title + (document.body?.innerText.length ?? 0)`, 3000).catch(e => {
				if (this.cdp.dead) throw this.cdp.dead;
				return "";
			});
			if (now !== shown) (shown = now), (same = Date.now());
			// Some requests never end: after five seconds of silence they do not count.
			const quiet = Date.now() - this.#moved;
			if (shown.startsWith("complete") && Date.now() - same > 1500 && quiet > (this.#busy.size ? 5000 : 1500)) return;
		}
	}
	/** Asks for the page and waits only until it starts to show. */
	async navigate(url: string) {
		this.#busy.clear();
		this.#status = 200;
		// Unanswered, the page that is there is the one to look at.
		const got = await this.send("Page.navigate", { url }, 30_000).catch(e => {
			if (e instanceof Unanswered) return {} as { errorText?: string };
			throw e;
		});
		// Aborted: the site went elsewhere by itself while this was opening.
		if (got.errorText && got.errorText !== "net::ERR_ABORTED") throw new Error(`the page did not open: ${got.errorText}`);
	}
	async go(url: string): Promise<Look> {
		await this.navigate(url);
		await this.settle();
		return this.look();
	}
	/** A page may change under the question: then the new one is asked. */
	async look(): Promise<Look> {
		for (let tries = 1; ; tries++) {
			try {
				const seen = await this.run(`({ at: location.origin + location.pathname, title: document.title.replace(/^\\(\\d+\\+?\\)\\s*/, ""), form: [...document.querySelectorAll("input[type=password],input[type=email]")].some(e => e.checkVisibility({ visibilityProperty: true })) })`, 5000);
				return { ...seen, status: this.#status };
			} catch (e) {
				if (tries > 3 || this.cdp.dead) throw e;
				await this.settle();
			}
		}
	}
	async picture(): Promise<Buffer> {
		const take = () => this.send("Page.captureScreenshot", { format: "jpeg", quality: 70 });
		// It only looks: asked again of the page that is there now.
		const { data } = await take().catch(e => (e instanceof Left ? take() : Promise.reject(e)));
		return Buffer.from(data, "base64");
	}
	async close() {
		this.#off();
		await this.cdp.send("Target.closeTarget", { targetId: this.target }).catch(() => {});
	}
}

/** With an icon of its own, or the browser would ask the site for one. */
const EMPTY = `<!doctype html><link rel="icon" href="data:,"><title>.</title>`;
/**
 * Runs `code` once on an empty page of each origin. The page is ours, served from here: the site is not asked anything,
 * so reading or writing what it keeps cannot renew or end a sign-in.
 */
async function inOrigins(cdp: Cdp, context: string, origins: string[], code: (page: Page, origin: string) => Promise<unknown>) {
	if (!origins.length) return;
	const helper = await Page.open(cdp, context);
	const off = cdp.listen((method, p, session) => {
		if (session === helper.session && method === "Fetch.requestPaused") void helper.send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "text/html" }], body: btoa(EMPTY) }).catch(() => {});
	});
	await helper.send("Network.setBypassServiceWorker", { bypass: true });
	await helper.send("Fetch.enable", { patterns: origins.map(o => ({ urlPattern: `${o}/*`, resourceType: "Document" })) });
	try {
		for (const origin of origins) {
			const loaded = new Promise<void>((done, fail) => {
				const late = setTimeout(() => (heard(), fail(new Error(`${origin} did not open`))), 15_000);
				const heard = cdp.listen((method, _, session) => {
					if (session === helper.session && method === "Page.loadEventFired") clearTimeout(late), heard(), done();
				});
			});
			// Should the next line fail, nobody comes to hear that this one did too.
			loaded.catch(() => {});
			await helper.send("Page.navigate", { url: `${origin}/.packet` });
			await loaded;
			await code(helper, origin);
		}
	} finally {
		off();
		await helper.close();
	}
}

const SENT = ["name", "value", "domain", "path", "secure", "httpOnly", "sameSite", "priority", "sourceScheme", "sourcePort", "partitionKey"] as const;
const scope = (context: string) => (context ? { browserContextId: context } : {});
export async function cookies(cdp: Cdp, context: string): Promise<Cookie[]> {
	const got = await cdp.send("Storage.getCookies", scope(context));
	return got.cookies.map((c: any) => ({ ...Object.fromEntries(SENT.filter(k => c[k] !== undefined).map(k => [k, c[k]])), expires: c.expires }));
}

/** What the space holds for these origins, and the cookies `wanted` says belong. */
export async function capture(cdp: Cdp, context: string, origins: string[], wanted: (c: Cookie) => boolean): Promise<State> {
	const state: State = { cookies: [], stores: {} };
	await inOrigins(cdp, context, origins, async (helper, origin) => {
		const kept = await helper.later(`(${store}).dump()`, 60_000);
		if (kept.local.length || kept.idb.length || kept.workers.length) state.stores[origin] = kept;
	});
	// After the pages: opening them sends nothing, so the cookies are those the site left.
	state.cookies = (await cookies(cdp, context)).filter(wanted);
	return state;
}

export async function restore(cdp: Cdp, context: string, state: State) {
	const set = state.cookies.map(({ expires, ...c }) => (expires > 0 ? { ...c, expires } : c));
	if (set.length) await cdp.send("Storage.setCookies", { cookies: set, ...scope(context) });
	await inOrigins(cdp, context, Object.keys(state.stores), (helper, origin) => helper.later(`(${store}).load(${JSON.stringify(state.stores[origin])})`, 60_000));
}
