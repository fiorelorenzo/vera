// @vitest-environment node
// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* The app in a real browser, the installed Chrome, with the core stood in at `invoke` (`../test/core.js`). */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import axe from "axe-core";
import puppeteer, { type Browser, type ElementHandle, type Page } from "puppeteer-core";
import { build, createServer, preview, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

declare global {
	interface Window {
		axe: typeof axe;
		__seed: Seeded;
		core: {
			state: {
				drafts: Record<string, string>;
				messages: Record<string, unknown[]>;
				conversations: unknown[];
			};
			calls: [string, Record<string, unknown>][];
			connection(now: string): void;
			sendAll(): void;
			add(conversation: string, ...messages: unknown[]): void;
			grow(conversation: string, message: string, text: string): void;
			put(conversation: string, message: string, change: object): void;
			list(change: object): void;
			gone(conversation: string): void;
		};
	}
}

const stand = readFileSync(new URL("../test/core.js", import.meta.url), "utf8");

let server: ViteDevServer;
let browser: Browser;
let address: string;

beforeAll(async () => {
	server = await createServer({
		root: fileURLToPath(new URL("..", import.meta.url)),
		logLevel: "error",
		server: { host: "127.0.0.1", port: 0, strictPort: false },
	});
	await server.listen();
	address = server.resolvedUrls?.local[0] as string;
	browser = await puppeteer.launch({ channel: "chrome", args: ["--no-sandbox"] });
}, 60_000);

afterAll(async () => {
	await browser?.close();
	await server?.close();
});

// ---- What the world holds.

type Seeded = {
	state?: object;
	silent?: string[];
	fails?: Record<string, string>;
	slow?: Record<string, number>;
	longest?: number;
	idle?: boolean;
	unreadable?: boolean;
};
type Said = { id: string; author: { kind: string; id: string }; at: number; text: string; state: unknown };

const NOW = Date.now();
const DONE = { over: "done" };
const mine = (id: string, text: string, state: unknown = DONE): Said => ({
	id,
	author: { kind: "person", id: "luca" },
	at: NOW,
	text,
	state,
});
const theirs = (id: string, text: string, state: unknown = DONE): Said => ({
	id,
	author: { kind: "agent", id: "a1" },
	at: NOW,
	text,
	state,
});
const talk = (id: string, title: string, at = NOW, space = "s1") => ({
	id,
	space,
	title,
	reach: "private",
	last: 2,
	at,
});

const RICH = `Ecco il **riepilogo** per il cliente, con [la scheda](https://example.com/scheda?a=1&b=2) e www.example.com.

## Cosa manca

1. La foto del cantiere
2. Il preventivo firmato
- [x] Bozza scritta
- [ ] Prova di stampa

> Sara Riva: servono entro venerdì.

\`\`\`sh
pnpm --filter catalogo build -- --output /tmp/catalogo-di-primavera-con-un-nome-molto-lungo.pdf
\`\`\`

| Voce | Quantità | Prezzo unitario | Totale | Consegna prevista | Note del fornitore |
|---|---:|---:|---:|---|---|
| Cataloghi a colori in carta riciclata | 500 | 1,20 € | 600,00 € | 19 marzo | da confermare |

<img src="x" onerror="window.hacked = true"> <script>window.hacked = true</script>

![Planimetria](https://example.com/pianta.png) [non aprire](javascript:window.hacked=true) &amp; fine.`;

const world = (more: object = {}) => ({
	conversations: [talk("c1", "Catalogo di primavera"), talk("c2", "Visita al cantiere", NOW - 90_000_000)],
	messages: {
		c1: [mine("m1", "Prepara il riepilogo per Sara Riva"), theirs("m2", RICH)],
		c2: [mine("m3", "Quando passa Paolo Greco?"), theirs("m4", "Giovedì alle 10.")],
	},
	...more,
});

// ---- Opening the app.

type Shown = { lang?: "it" | "en"; theme?: "light" | "dark"; width?: number; height?: number; phone?: boolean };

async function open(seed: Seeded = { state: world() }, shown: Shown = {}) {
	const { lang = "it", theme = "light", width = 1280, height = 800, phone = width < 600 } = shown;
	const context = await browser.createBrowserContext();
	await context.overridePermissions(new URL(address).origin, ["clipboard-read", "clipboard-sanitized-write"]);
	const page = await context.newPage();
	page.setDefaultTimeout(10_000);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(String(error)));
	page.on("console", (message) => {
		// The page has no icon of its own to be asked for: the app's window has one.
		if (message.type() === "error" && !message.location().url?.endsWith("/favicon.ico")) errors.push(message.text());
	});
	await page.setViewport({ width, height, hasTouch: phone, isMobile: phone });
	await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: theme }]);
	await page.evaluateOnNewDocument(
		`window.__seed = ${JSON.stringify(seed)};
		Object.defineProperty(navigator, "languages", { get: () => [${JSON.stringify(lang)}] });
		${stand}`,
	);
	await page.goto(address, { waitUntil: "networkidle0" });
	await page.waitForSelector("main");
	await page.evaluate(() => document.fonts.ready.then(() => {}));
	return Object.assign(page, {
		errors,
		/** Closes the page and what it kept. */
		done: async () => {
			expect(errors).toEqual([]);
			await context.close();
		},
	});
}

const settle = (page: Page) =>
	page.evaluate(async () => {
		const ending = document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity);
		await Promise.all(ending.map((a) => a.finished.catch(() => {})));
	});

const has = (page: Page, text: string) =>
	page.waitForFunction((text) => document.body.innerText.includes(text), {}, text);
const text = (page: Page) => page.evaluate(() => document.body.innerText);
const calls = (page: Page, command: string) =>
	page.evaluate((command) => window.core.calls.filter(([name]) => name === command).map(([, args]) => args), command);

async function press(page: Page, name: string, selector = "button, a, [role=radio], label") {
	const found = await page.evaluateHandle(
		(selector, name) =>
			[...document.querySelectorAll<HTMLElement>(selector)].find(
				(e) => (e.getAttribute("aria-label") ?? e.textContent)?.trim() === name && e.offsetParent !== null,
			),
		selector,
		name,
	);
	const element = found.asElement();
	if (!element) throw new Error(`nothing to press named ${name}`);
	await (element as ElementHandle<Element>).click();
}
const openTalk = async (page: Page, title: string) => {
	await page.evaluate((title) => {
		const row = [...document.querySelectorAll("nav button")].find((b) => b.textContent?.includes(title));
		(row as HTMLElement).click();
	}, title);
	await page.waitForFunction((title) => document.querySelector("h1")?.textContent === title, {}, title);
	// The messages arrive after the screen: what a test does next is done to them.
	await page.waitForFunction(() => {
		const row = document.querySelector("nav [aria-current]")?.closest("li");
		const held = window.core.state.messages[row?.id.replace("talk-", "") ?? ""]?.length;
		return !held || window.__seed.unreadable || !!document.querySelector("main [data-message]");
	});
};
const field = (page: Page) => page.$eval("textarea", (e) => e.value);
const rows = (page: Page) =>
	page.$$eval("[role=listitem][data-message]", (all) => all.map((row) => (row as HTMLElement).dataset.message));

// ---- The list and starting.

describe("the list", () => {
	test("says when there is nothing, and a conversation starts at once also with no connection", async () => {
		const page = await open({ state: { connection: "offline" } }, { width: 390 });
		await has(page, "Nessuna conversazione");
		await has(page, "Nessuna connessione");
		await page.type("textarea", "Preventivo per Giulia Conti");
		await page.keyboard.down("Shift");
		await page.keyboard.press("Enter");
		await page.keyboard.up("Shift");
		await page.type("textarea", "con le foto");
		await press(page, "Invia");
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Preventivo per Giulia Conti");
		await has(page, "In attesa di invio");
		expect(await calls(page, "start")).toEqual([
			{ space: "s1", title: "Preventivo per Giulia Conti", reach: "private" },
		]);
		expect((await calls(page, "say")).map((args) => args.text)).toEqual(["Preventivo per Giulia Conti\ncon le foto"]);
		expect(await field(page)).toBe("");
		await page.goBack();
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Vera");
		expect(await page.$eval("nav li", (row) => row.textContent)).toContain("In attesa di invio");
		await page.done();
	}, 30_000);

	test("is by space when there are several, the last one touched first", async () => {
		const one = await open();
		expect(await one.$$eval("nav h3", (all) => all.length)).toBe(0);
		expect(await one.$$eval("nav li", (all) => all.map((row) => row.textContent?.slice(0, 8)))).toEqual([
			"Catalogo",
			"Visita a",
		]);
		await one.done();
		const two = await open({
			state: world({
				spaces: [
					{ id: "s2", kind: "team", name: "Studio Nord", role: "member" },
					{ id: "s1", kind: "personal", name: "Luca", role: "owner" },
				],
				conversations: [talk("c1", "Ferie", NOW - 5), talk("c9", "Sito dello studio", NOW, "s2")],
			}),
		});
		expect(await two.$$eval("nav h3", (all) => all.map((h) => h.textContent))).toEqual(["Personale", "Studio Nord"]);
		// A new one goes where it is chosen.
		await press(two, "Studio Nord", "main label");
		await two.type("textarea", "Orari di gennaio");
		await two.keyboard.press("Enter");
		await two.waitForFunction(() => document.querySelector("h1")?.textContent === "Orari di gennaio");
		expect((await calls(two, "start"))[0]?.space).toBe("s2");
		await two.done();
	}, 30_000);

	test("says what has not left and what was begun", async () => {
		const page = await open({
			state: world({
				connection: "offline",
				messages: { c1: [mine("m1", "Uno", "waiting"), mine("m2", "Due", "waiting")], c2: [] },
				drafts: { c2: "mezza frase" },
			}),
		});
		const lines = await page.$$eval("nav li", (all) => all.map((row) => row.textContent));
		expect(lines[0]).toContain("2 messaggi in attesa di invio");
		expect(lines[1]).toContain("Bozza");
		await page.done();
	}, 30_000);
});

// ---- Writing.

describe("writing", () => {
	test("keeps a draft for each conversation, also when the app is started again", async () => {
		const page = await open();
		await openTalk(page, "Catalogo di primavera");
		await page.type("textarea", "Per Sara: ");
		await openTalk(page, "Visita al cantiere");
		expect(await field(page)).toBe("");
		await page.type("textarea", "Chiedi l'orario");
		await page.reload({ waitUntil: "networkidle0" });
		await page.waitForSelector("textarea");
		expect(await field(page)).toBe("Chiedi l'orario");
		await openTalk(page, "Catalogo di primavera");
		expect(await field(page)).toBe("Per Sara: ");
		await page.focus("textarea");
		await page.keyboard.press("Enter");
		await page.waitForFunction(() => document.querySelector("textarea")?.value === "");
		expect(await page.evaluate(() => window.core.state.drafts)).toEqual({ c2: "Chiedi l'orario" });
		await page.done();
	}, 30_000);

	test("sends with Enter, and Shift+Enter starts a line", async () => {
		const page = await open();
		await openTalk(page, "Visita al cantiere");
		await page.focus("textarea");
		await page.keyboard.type("prima");
		await page.keyboard.down("Shift");
		await page.keyboard.press("Enter");
		await page.keyboard.up("Shift");
		await page.keyboard.type("seconda");
		expect(await calls(page, "say")).toEqual([]);
		await page.keyboard.press("Enter");
		await page.waitForFunction(() => document.querySelector("textarea")?.value === "");
		expect((await calls(page, "say")).map((args) => args.text)).toEqual(["prima\nseconda"]);
		await page.done();
	}, 30_000);

	test("says that a text is too long before it is sent", async () => {
		const page = await open({ state: world(), longest: 20 });
		await openTalk(page, "Visita al cantiere");
		// Two bytes each: the limit is in bytes.
		await page.type("textarea", "èèèèèèèèèèè");
		await has(page, "Troppo lungo: togli circa 2 caratteri");
		expect(await page.$eval('button[aria-label="Invia"]', (b) => (b as HTMLButtonElement).disabled)).toBe(true);
		await page.keyboard.press("Enter");
		expect(await calls(page, "say")).toEqual([]);
		await page.keyboard.press("Backspace");
		await page.waitForFunction(() => !document.body.innerText.includes("Troppo lungo"));
		await page.keyboard.press("Enter");
		await page.waitForFunction(() => document.querySelector("textarea")?.value === "");
		await page.done();
	}, 30_000);

	test("has no talk button while there is no voice", async () => {
		const page = await open();
		expect(await page.$('button[aria-label="Parla"]')).toBeNull();
		await page.done();
	});

	test("keeps the field above a keyboard that covers the screen", async () => {
		const page = await open({ state: world() }, { width: 390, height: 800 });
		await openTalk(page, "Catalogo di primavera");
		// What a phone does when the keys come up: less is seen.
		await page.setViewport({ width: 390, height: 420, hasTouch: true, isMobile: true });
		await page.waitForFunction(() => {
			const box = (document.querySelector("textarea") as Element).getBoundingClientRect();
			return box.bottom <= 420 && box.top > 200;
		});
		await page.done();
	}, 30_000);
});

// ---- What an agent writes.

describe("the text of an agent", () => {
	test("is drawn as Markdown and never as a page", async () => {
		const page = await open();
		const requests: string[] = [];
		page.on("request", (request) => requests.push(request.url()));
		await openTalk(page, "Catalogo di primavera");
		await page.waitForSelector("[data-how] table");
		const seen = await page.evaluate(() => {
			const answer = document.querySelector('[data-message="m2"]') as HTMLElement;
			return {
				hacked: (window as unknown as { hacked?: boolean }).hacked ?? false,
				tags: answer.querySelectorAll("img, script, iframe, form, input").length,
				links: [...answer.querySelectorAll("a")].map((a) => a.getAttribute("href")),
				text: answer.innerText,
				bold: answer.querySelector("strong")?.textContent,
				ordered: answer.querySelectorAll("ol li").length,
			};
		});
		expect(seen.hacked).toBe(false);
		expect(seen.tags).toBe(0);
		expect(seen.links).toEqual([
			"https://example.com/scheda?a=1&b=2",
			"http://www.example.com/",
			"https://example.com/pianta.png",
		]);
		expect(seen.text).toContain('<img src="x" onerror=');
		expect(seen.text).toContain("non aprire & fine.");
		expect(seen.bold).toBe("riepilogo");
		expect(seen.ordered).toBe(2);
		expect(requests.filter((url) => url.includes("example.com"))).toEqual([]);
		await page.done();
	}, 30_000);

	test("is shown as written when it is built to break the reader", async () => {
		const deep = `${"> ".repeat(20_000)}in fondo`;
		const page = await open({ state: world({ messages: { c2: [theirs("m1", deep), theirs("m2", "Dopo.")] } }) });
		await openTalk(page, "Visita al cantiere");
		await has(page, "Dopo.");
		await has(page, "in fondo");
		await page.done();
	}, 60_000);

	test("opens a link in the system's browser only after the person has seen the address", async () => {
		const page = await open();
		await openTalk(page, "Catalogo di primavera");
		const where = page.url();
		await press(page, "la scheda", "a");
		await page.waitForSelector("dialog[open]");
		expect(await page.$eval("dialog p", (p) => p.textContent)).toBe("https://example.com/scheda?a=1&b=2");
		await press(page, "Annulla", "dialog button");
		expect(await calls(page, "open_link")).toEqual([]);
		await press(page, "la scheda", "a");
		await press(page, "Apri", "dialog button");
		expect(await calls(page, "open_link")).toEqual([{ address: "https://example.com/scheda?a=1&b=2" }]);
		// A middle click opens nothing either.
		await (await page.$('a[href^="https://example.com/scheda"]'))?.click({ button: "middle" });
		expect((await browser.pages()).filter((p) => p.url().includes("example.com"))).toEqual([]);
		expect(page.url()).toBe(where);
		await page.done();
	}, 30_000);

	test("has code that is copied as written, and tables and code that scroll alone", async () => {
		const page = await open({ state: world() }, { width: 390 });
		await openTalk(page, "Catalogo di primavera");
		await press(page, "Copia", "figure button");
		await has(page, "Copiato");
		expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
			"pnpm --filter catalogo build -- --output /tmp/catalogo-di-primavera-con-un-nome-molto-lungo.pdf",
		);
		const widths = await page.evaluate(() => ({
			page: document.documentElement.scrollWidth,
			list: (document.querySelector("[data-groups]") as Element).closest("section")?.scrollWidth,
			alone: [...document.querySelectorAll('pre, section[aria-label="Tabella"]')].map(
				(e) => e.scrollWidth > e.clientWidth,
			),
		}));
		expect(widths).toEqual({ page: 390, list: 390, alone: [true, true] });
		await page.done();
	}, 30_000);

	test("arrives a piece at a time", async () => {
		const page = await open();
		await openTalk(page, "Visita al cantiere");
		await page.evaluate((message) => window.core.add("c2", message), theirs("m9", "Controllo", "writing"));
		await page.waitForSelector('[data-message="m9"][aria-busy="true"]');
		await page.evaluate(() => window.core.grow("c2", "m9", " l'agenda e **confermo**."));
		await has(page, "Controllo l'agenda e confermo.");
		await page.evaluate(() => window.core.put("c2", "m9", { state: { over: "stopped" } }));
		await has(page, "Interrotto");
		expect(await page.$('[data-message="m9"][aria-busy="true"]')).toBeNull();
		await page.done();
	}, 30_000);
});

// ---- What waits, what was refused, the connection.

describe("what did not go", () => {
	const returned = (why: string, message = "r1", conversation = "c2", words = "Sposta a venerdì") => ({
		asked: { kind: "message", conversation, message },
		conversation,
		text: words,
		why,
	});

	test.each([
		["outdated", "troppo vecchia per il server", true],
		["too_long", "supera la lunghezza massima", true],
		["not_allowed", "Non hai il permesso", false],
		["unknown", "non esiste più", false],
	] as const)(
		"says why a message was refused: %s",
		async (why, reason, rewritable) => {
			const page = await open({ state: world({ returned: [returned(why)] }) });
			expect(await page.$eval("nav", (nav) => nav.textContent)).toContain("Non inviato");
			await openTalk(page, "Visita al cantiere");
			await has(page, reason);
			await has(page, "Sposta a venerdì");
			const actions = await page.$$eval("main button", (all) => all.map((b) => b.textContent));
			expect(actions.includes("Modifica")).toBe(rewritable);
			await press(page, rewritable ? "Modifica" : "Elimina", "main button");
			await page.waitForFunction(() => !document.body.innerText.includes("Messaggio non inviato"));
			expect(await field(page)).toBe(rewritable ? "Sposta a venerdì" : "");
			await page.done();
		},
		30_000,
	);

	test("gives back a waiting message that is cancelled", async () => {
		const page = await open({
			state: world({ connection: "offline", messages: { c2: [mine("m5", "Da annullare", "waiting")] } }),
		});
		await openTalk(page, "Visita al cantiere");
		await press(page, "Annulla", "main button");
		await page.waitForFunction(() => document.querySelector("textarea")?.value === "Da annullare");
		expect(await rows(page)).toEqual([]);
		expect(await calls(page, "dismiss")).toEqual([{ asked: { kind: "message", conversation: "c2", message: "m5" } }]);
		await page.done();
	}, 30_000);

	test("shows a conversation that was not started, and lets its text be written again", async () => {
		const refused = {
			asked: { kind: "conversation", conversation: "c7" },
			conversation: "c7",
			text: "Preventivo cucina",
			why: "not_allowed",
		};
		const page = await open({ state: world({ returned: [refused] }) });
		await has(page, "Conversazione non avviata");
		await press(page, "Scrivi di nuovo");
		await page.waitForFunction(() => document.querySelector("textarea")?.value === "Preventivo cucina");
		await page.done();
	}, 30_000);

	test("says that the open conversation is gone", async () => {
		const page = await open();
		await openTalk(page, "Visita al cantiere");
		await page.evaluate(() => window.core.gone("c2"));
		await has(page, "Conversazione non disponibile");
		expect(await page.$("textarea")).toBeNull();
		await page.done();
	}, 30_000);
});

describe("the connection", () => {
	test("is said only when it matters, and what waited is said to have left", async () => {
		const page = await open();
		expect(await text(page)).not.toMatch(/connessione|Connesso/i);
		await openTalk(page, "Visita al cantiere");
		await page.evaluate(() => window.core.connection("offline"));
		await has(page, "Nessuna connessione");
		await has(page, "aggiornate alle");
		// A try to connect does not change what is said.
		await page.evaluate(() => window.core.connection("connecting"));
		await sleep(100);
		await has(page, "Nessuna connessione");
		await page.type("textarea", "Arrivo alle 11");
		await page.keyboard.press("Enter");
		await has(page, "In attesa di invio");
		await press(page, "Riprova");
		expect((await calls(page, "network_back")).length).toBe(1);
		await page.evaluate(() => {
			window.core.connection("online");
			window.core.sendAll();
		});
		await has(page, "Connesso. Inviato 1 messaggio in attesa.");
		await page.waitForFunction(() => !document.querySelector("header")?.textContent?.includes("Connesso."), {
			timeout: 8000,
		});
		await page.done();
	}, 30_000);

	test("says that it was put out as one device too many, and can come back", async () => {
		const page = await open();
		await page.evaluate(() => window.core.connection("too_many_devices"));
		await has(page, "Scollegato: ci sono troppi tuoi dispositivi collegati.");
		await press(page, "Riprova");
		expect(await calls(page, "network_back")).toHaveLength(1);
		await page.done();
	}, 30_000);

	test.each([
		["signed_out", "Il server non accetta questo accesso"],
		["outdated", "troppo vecchia per il server"],
	])(
		"says %s plainly",
		async (now, sentence) => {
			const page = await open();
			await page.evaluate((now) => window.core.connection(now), now);
			await has(page, sentence);
			await page.done();
		},
		30_000,
	);

	test("says that messages are being fetched only when that lasts", async () => {
		const page = await open({
			state: world({
				conversations: [{ ...talk("c3", "Lunga"), behind: true }],
				messages: { c3: [] },
			}),
		});
		await openTalk(page, "Lunga");
		expect(await text(page)).not.toContain("Sto recuperando");
		await has(page, "Sto recuperando i messaggi");
		await page.done();
	}, 30_000);
});

describe("when nothing can be shown", () => {
	test.each([
		["in_use", "Vera è già aperta"],
		["signed_out", "Accesso mancante"],
		["wrong_key", "La copia non si apre"],
		["keychain", "Il portachiavi non risponde"],
		["storage", "La copia non si legge"],
	])(
		"says why: %s",
		async (problem, title) => {
			const page = await open({ fails: { watch_list: problem, watch_connection: problem, drafts: problem } });
			await has(page, title);
			// Opening it again is the only thing that helps: there is no button that would do nothing.
			expect(await page.$("button")).toBeNull();
			await page.done();
		},
		30_000,
	);

	test("says that the core does not answer, and can try again", async () => {
		const page = await open({ silent: ["watch_list", "drafts"] });
		await page.waitForFunction(() => document.body.innerText.includes("Vera non risponde"), { timeout: 12_000 });
		expect(await page.$$eval("button", (all) => all.map((b) => b.textContent))).toEqual(["Riprova"]);
		await page.done();
	}, 30_000);
});

// ---- One at a time on a phone, side by side on a large screen, and the keyboard.

describe("the shell", () => {
	test("shows one thing at a time on a phone and both on a large screen", async () => {
		const visible = (page: Page) =>
			page.evaluate(() =>
				[...document.querySelectorAll("nav, main")].map(
					(e) => !!(e as HTMLElement).offsetParent || getComputedStyle(e).position === "fixed",
				),
			);
		const phone = await open({ state: world() }, { width: 390 });
		await openTalk(phone, "Visita al cantiere");
		expect(await visible(phone)).toEqual([false, true]);
		await press(phone, "Indietro");
		await phone.waitForFunction(() => document.querySelector("h1")?.textContent === "Vera");
		expect(await visible(phone)).toEqual([true, true]);
		// The focus is back on the conversation that was open.
		expect(await phone.evaluate(() => document.activeElement?.textContent)).toContain("Visita al cantiere");
		await phone.done();
		const desk = await open();
		await openTalk(desk, "Visita al cantiere");
		expect(await visible(desk)).toEqual([true, true]);
		const [list, stage] = await desk.$$eval("nav, main", (all) => all.map((e) => e.getBoundingClientRect().x));
		expect(list).toBeGreaterThan(stage as number);
		// From one conversation to another, back still closes them all.
		await openTalk(desk, "Catalogo di primavera");
		await desk.goBack();
		await desk.waitForFunction(() => document.querySelector("h1")?.textContent === "Vera");
		await desk.done();
	}, 30_000);

	test("is used with the keyboard alone", async () => {
		const page = await open();
		const focused = () =>
			page.evaluate(() => {
				const e = document.activeElement as HTMLElement;
				return e.getAttribute("aria-label") ?? e.textContent?.trim() ?? e.tagName;
			});
		const tabTo = async (name: string) => {
			for (let i = 0; i < 40; i++) {
				if ((await focused()).includes(name)) return;
				await page.keyboard.press("Tab");
			}
			throw new Error(`${name} is not reached`);
		};
		// Writing is where the focus starts.
		expect(await focused()).toBe("Messaggio");
		await page.keyboard.down("Shift");
		for (let i = 0; i < 6 && !(await focused()).includes("Catalogo"); i++) await page.keyboard.press("Tab");
		await page.keyboard.up("Shift");
		await tabTo("Catalogo");
		await page.keyboard.press("Enter");
		await page.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA");
		// The messages arrive after the field: tabbing before they are there would not find what is in them. And the
		// part that scrolls holds the words of the link too, so the link itself is waited for.
		await page.waitForSelector('[data-message="m2"] a');
		const onLink = async () => (await focused()) === "la scheda";
		await page.keyboard.down("Shift");
		for (let i = 0; i < 20 && !(await onLink()); i++) await page.keyboard.press("Tab");
		await page.keyboard.up("Shift");
		expect(await focused()).toBe("la scheda");
		await page.keyboard.press("Enter");
		await page.waitForSelector("dialog[open]");
		await page.keyboard.press("Escape");
		await page.waitForFunction(() => !document.querySelector("dialog[open]"));
		expect(await focused()).toBe("la scheda");
		await page.keyboard.press("Escape");
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Vera");
		await page.done();
	}, 30_000);
});

// ---- A long conversation.

const long = (count: number): Said[] =>
	Array.from({ length: count }, (_, i) =>
		i % 3 === 0
			? mine(`m${i}`, `Riga ${i}: controlla il catalogo di primavera`)
			: theirs(
					`m${i}`,
					i % 9 === 1
						? `Riga ${i}:\n\n- prima voce\n- seconda voce\n\n\`\`\`\nnpm run stampa -- ${i}\n\`\`\``
						: `Riga ${i}: ${"il catalogo è quasi pronto. ".repeat(1 + (i % 5))}`,
				),
	);

const scroller = 'section[aria-label="Messaggi"], section[aria-label="Messages"]';
const distance = (page: Page) => page.$eval(scroller, (e) => e.scrollHeight - e.clientHeight - e.scrollTop);
/** The first message on the screen and how far from the top of the conversation it is. */
const reading = (page: Page) =>
	page.$eval(scroller, (e) => {
		const top = e.getBoundingClientRect().top;
		const row = [...e.querySelectorAll<HTMLElement>("[data-message]")].find(
			(r) => r.getBoundingClientRect().bottom > top,
		) as HTMLElement;
		return { id: row.dataset.message as string, top: Math.round(row.getBoundingClientRect().top - top) };
	});
const frames = (page: Page, n = 3) =>
	page.evaluate(async (n) => {
		for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame);
	}, n);

describe("a long conversation", () => {
	const state = () => ({ conversations: [talk("c3", "Lunga")], messages: { c3: long(600) } });
	const all = (page: Page, count: number) =>
		page.waitForFunction((count) => document.querySelectorAll("[data-message]").length === count, {}, count);

	test.each([390, 1280])(
		"stays at the end only for who is at the end, at %i px",
		async (width) => {
			const page = await open({ state: state() }, { width });
			await openTalk(page, "Lunga");
			await all(page, 600);
			await frames(page);
			expect(await distance(page)).toBeLessThan(2);

			// At the end: the answer that grows is followed.
			await page.evaluate((m) => window.core.add("c3", m), theirs("w", "Ci sono.", "writing"));
			for (let i = 0; i < 5; i++) {
				await page.evaluate(() => window.core.grow("c3", "w", `\n\n${"Ancora una riga. ".repeat(8)}`));
				await frames(page);
				expect(await distance(page)).toBeLessThan(2);
			}

			// Scrolled up: what is being read does not move, whatever grows below or above.
			await page.hover(scroller);
			await page.mouse.wheel({ deltaY: -3000 });
			await page.waitForFunction((s) => (document.querySelector(s) as Element).scrollTop > 0, {}, scroller);
			await sleep(400);
			const before = await reading(page);
			expect(await distance(page)).toBeGreaterThan(1000);
			await page.evaluate(() => window.core.grow("c3", "w", `\n\n${"Sotto. ".repeat(200)}`));
			await page.evaluate((m) => window.core.add("c3", m), theirs("n1", "Una cosa nuova."));
			await page.evaluate((m) => window.core.add("c3", m), theirs("n2", "E un'altra."));
			await frames(page);
			expect(await reading(page)).toEqual(before);
			// Above what is being read.
			const above = await page.evaluate((id) => {
				const rows = [...document.querySelectorAll<HTMLElement>("[data-message]")];
				return rows[rows.findIndex((r) => r.dataset.message === id) - 2]?.dataset.message as string;
			}, before.id);
			await page.evaluate((id) => window.core.put("c3", id, { text: "Testo lungo. ".repeat(300) }), above);
			await frames(page);
			const after = await reading(page);
			expect(after.id).toBe(before.id);
			expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(2);

			// The way back says how much is new.
			await has(page, "2 nuovi messaggi");
			await press(page, "2 nuovi messaggi");
			await frames(page);
			expect(await distance(page)).toBeLessThan(2);
			await page.waitForFunction(() => !document.body.innerText.includes("nuovi messaggi"));
			await page.done();
		},
		60_000,
	);

	test("keeps the place where the browser cannot hold it by itself", async () => {
		const page = await open({ state: state() });
		// As on a WebKit with no scroll anchoring.
		await page.addStyleTag({ content: "* { overflow-anchor: none !important; }" });
		await page.evaluate(() => {
			const supports = CSS.supports.bind(CSS);
			CSS.supports = ((property: string, value?: string) =>
				property !== "overflow-anchor" && supports(property, value as string)) as typeof CSS.supports;
		});
		await openTalk(page, "Lunga");
		await all(page, 600);
		await page.hover(scroller);
		await page.mouse.wheel({ deltaY: -3000 });
		await sleep(400);
		const before = await reading(page);
		await page.evaluate((id) => {
			const n = Number(id.slice(1));
			window.core.put("c3", `m${n - 3}`, { text: "Testo lungo. ".repeat(300) });
		}, before.id);
		await frames(page);
		const after = await reading(page);
		expect(after.id).toBe(before.id);
		expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(2);
		await page.done();
	}, 60_000);

	test("goes to what the person just sent", async () => {
		const page = await open({ state: state() });
		await openTalk(page, "Lunga");
		await all(page, 600);
		await page.hover(scroller);
		await page.mouse.wheel({ deltaY: -3000 });
		await has(page, "Vai alla fine");
		await page.type("textarea", "Fatto");
		await page.keyboard.press("Enter");
		await page.waitForFunction(() => !document.body.innerText.includes("Vai alla fine"));
		expect(await distance(page)).toBeLessThan(2);
		await page.done();
	}, 60_000);

	test("is all there to be selected and searched, ten thousand events of it", async () => {
		// Ten thousand events: a message is one, an answer two.
		const messages = long(6000);
		const page = await open({ state: { conversations: [talk("c3", "Lunga")], messages: { c3: messages } } });
		await openTalk(page, "Lunga");
		// The end is there first.
		await has(page, "Riga 5999");
		await page.waitForFunction(() => document.querySelectorAll("[data-message]").length === 6000, {
			timeout: 60_000,
		});
		await frames(page);
		expect(await distance(page)).toBeLessThan(2);
		const found = await page.evaluate(() => {
			const list = document.querySelector("[data-groups]") as Element;
			getSelection()?.selectAllChildren(list);
			const selected = getSelection()?.toString() ?? "";
			getSelection()?.removeAllRanges();
			const find = (window as unknown as { find(text: string): boolean }).find.bind(window);
			return {
				selected: selected.includes("Riga 3:"),
				found: find("Riga 3:"),
				text: list.textContent?.includes("Riga 3:"),
			};
		});
		expect(found).toEqual({ selected: true, found: true, text: true });
		await page.done();
	}, 120_000);
});

// ---- What an independent review found.

/** What a screen reader is told, which is not what is on the screen. */
const announced = (page: Page, text: string) =>
	page.waitForFunction(
		(text) =>
			[...document.querySelectorAll('body > [role="status"], dialog > [role="status"]')].some(
				(region) => region.textContent === text,
			),
		{},
		text,
	);

describe("the person's words are never lost", () => {
	const refused = (why: string) => ({
		asked: { kind: "message", conversation: "c2", message: "r1" },
		conversation: "c2",
		text: "Sposta a venerdì",
		why,
	});

	test("a cancelled message goes under what is already in the field", async () => {
		const page = await open({
			state: world({
				connection: "offline",
				messages: { c2: [mine("m5", "Da annullare", "waiting")] },
				drafts: { c2: "altro" },
			}),
		});
		await openTalk(page, "Visita al cantiere");
		await press(page, "Annulla", "main button");
		await page.waitForFunction(() => document.querySelector("textarea")?.value === "altro\nDa annullare");
		expect(await page.evaluate(() => window.core.state.drafts.c2)).toBe("altro\nDa annullare");
		await page.done();
	}, 30_000);

	test("nothing is dismissed while its text is not saved elsewhere", async () => {
		const page = await open({ state: world({ returned: [refused("too_long")] }), fails: { set_draft: "storage" } });
		await openTalk(page, "Visita al cantiere");
		await press(page, "Modifica", "main button");
		await has(page, "La bozza non viene salvata sul dispositivo.");
		expect(await calls(page, "dismiss")).toEqual([]);
		await has(page, "Messaggio non inviato");
		await page.done();
	}, 30_000);

	test("a conversation that was not started is written again with what was written into it", async () => {
		const conversation = "c7";
		const start = { asked: { kind: "conversation", conversation }, conversation, text: "Preventivo cucina…" };
		const message = { asked: { kind: "message", conversation, message: "r2" }, conversation };
		const page = await open({
			state: world({
				returned: [
					{ ...start, why: "not_allowed" },
					{ ...message, text: "Preventivo cucina per Giulia Conti, con le misure", why: "not_allowed" },
				],
			}),
		});
		await press(page, "Scrivi di nuovo");
		await page.waitForFunction(
			() => document.querySelector("textarea")?.value === "Preventivo cucina per Giulia Conti, con le misure",
		);
		await page.waitForFunction(() => !document.body.innerText.includes("non avviata"));
		expect((await calls(page, "dismiss")).map((args) => args.asked)).toEqual([start.asked, message.asked]);
		await page.done();
	}, 30_000);

	test("a send that is on its way does not take what is written meanwhile, and is not made twice", async () => {
		const page = await open({ state: world(), slow: { say: 1500 } });
		await openTalk(page, "Visita al cantiere");
		await page.type("textarea", "Prima");
		await page.keyboard.press("Enter");
		await openTalk(page, "Catalogo di primavera");
		await openTalk(page, "Visita al cantiere");
		await page.focus("textarea");
		await page.keyboard.press("Enter");
		await page.type("textarea", "Seconda");
		await sleep(2000);
		expect(await field(page)).toBe("Seconda");
		expect((await calls(page, "say")).map((args) => args.text)).toEqual(["Prima"]);
		expect(await page.evaluate(() => window.core.state.drafts.c2)).toBe("Seconda");
		await page.done();
	}, 30_000);
});

test("only messages that reached the server are counted as sent", async () => {
	const page = await open({ state: { connection: "offline" } });
	await page.type("textarea", "Uno");
	await page.keyboard.press("Enter");
	// In the conversation, not only in the list: before that the field is still the one that started it.
	await page.waitForSelector('[data-how="waiting"]');
	await page.type("textarea", "Due");
	await page.keyboard.press("Enter");
	await page.waitForFunction(() => document.querySelectorAll('[data-how="waiting"]').length === 2);
	await page.evaluate(() =>
		(
			[...document.querySelectorAll("main button")].filter((b) => b.textContent === "Annulla").at(-1) as HTMLElement
		).click(),
	);
	await page.waitForFunction(() => document.querySelectorAll('[data-how="waiting"]').length === 1);
	await page.evaluate(() => {
		window.core.connection("online");
		window.core.sendAll();
	});
	await has(page, "Connesso. Inviato 1 messaggio in attesa.");
	await page.done();
}, 30_000);

describe("a text built to be too much", () => {
	const wide = (n: number) => `${"|a".repeat(n)}|\n${"|-".repeat(n)}|\n${"|x|\n".repeat(n)}`;
	test.each([
		["a table of four million cells", wide(2000)],
		["emphasis that never closes", "**a* ".repeat(13_000)],
		["thousands of links", "[a](https://example.com/x) ".repeat(9000)],
		["lists inside lists", Array.from({ length: 600 }, (_, i) => `${"  ".repeat(i)}- x`).join("\n")],
		["a list of thousands", "- x\n".repeat(20_000)],
	])(
		"is shown as written, with a copy: %s",
		async (_, text) => {
			const page = await open({ state: world({ messages: { c2: [theirs("m1", text), theirs("m2", "Dopo.")] } }) });
			page.setDefaultTimeout(8000);
			await openTalk(page, "Visita al cantiere");
			await has(page, "Dopo.");
			await has(page, "Questo messaggio è troppo complesso da formattare");
			expect(await page.$$eval('[data-message="m1"] *', (all) => all.length)).toBeLessThan(20);
			await press(page, "Copia", '[data-message="m1"] button');
			await has(page, "Copiato");
			expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);
			await page.done();
		},
		60_000,
	);

	test.each([
		["from an agent", theirs("m1", "a".repeat(200_000))],
		["from the person", mine("m1", "a".repeat(200_000))],
		["from an agent, still formatted", theirs("m1", "a".repeat(90_000))],
	])(
		"one word of two hundred thousand letters %s does not stop the app",
		async (_, message) => {
			const page = await open({ state: world({ messages: { c2: [message, theirs("m2", "Dopo.")] } }) }, { width: 390 });
			const began = Date.now();
			await openTalk(page, "Visita al cantiere");
			await has(page, "Dopo.");
			expect(Date.now() - began).toBeLessThan(5000);
			// Nothing reaches past the side of the screen, nor past the conversation it is in.
			expect(
				await page.$eval(scroller, (e) => [e.scrollWidth - e.clientWidth, document.documentElement.scrollWidth]),
			).toEqual([0, 390]);
			await page.done();
		},
		60_000,
	);

	test("a long block of code is still code", async () => {
		const code = `\`\`\`py\n${"a_b = c * d  # [x]\n".repeat(3000)}\`\`\``;
		const page = await open({ state: world({ messages: { c2: [theirs("m1", code)] } }) });
		await openTalk(page, "Visita al cantiere");
		await page.waitForSelector('[data-message="m1"] pre');
		await page.done();
	}, 30_000);
});

test("an address with a name or a password in it is not a link", async () => {
	const text =
		"[uno](https://www.example.com%2Faccesso@evil.example/x) [due](https://luca:x@example.com) https://a@example.com/ [tre](mailto:luca@example.com)";
	const page = await open({ state: world({ messages: { c2: [theirs("m1", text)] } }) });
	await openTalk(page, "Visita al cantiere");
	await page.waitForSelector('[data-message="m1"] a');
	expect(await page.$$eval('[data-message="m1"] a', (all) => all.map((a) => a.getAttribute("href")))).toEqual([
		"mailto:luca@example.com",
	]);
	await page.done();
}, 30_000);

test("a link written before its address arrives becomes a link when it does", async () => {
	const page = await open();
	await openTalk(page, "Visita al cantiere");
	await page.evaluate((m) => window.core.add("c2", m), theirs("m9", "Ecco [la scheda][s].", "writing"));
	await has(page, "[la scheda][s]");
	await page.evaluate(() => window.core.grow("c2", "m9", "\n\n[s]: https://example.com/s"));
	await page.waitForSelector('[data-message="m9"] a[href="https://example.com/s"]');
	await page.done();
}, 30_000);

test("back with an address on show closes the question, not the conversation", async () => {
	const page = await open({ state: world() }, { width: 390 });
	await openTalk(page, "Catalogo di primavera");
	await press(page, "la scheda", "a");
	await page.waitForSelector("dialog[open]");
	await page.goBack();
	await page.waitForFunction(() => !document.querySelector("dialog[open]"));
	expect(await page.$eval("h1", (h) => h.textContent)).toBe("Catalogo di primavera");
	// Closed by its button it leaves no step behind: one back still leaves the conversation.
	await press(page, "la scheda", "a");
	await press(page, "Annulla", "dialog button");
	await page.waitForFunction(() => !document.querySelector("dialog[open]"));
	await press(page, "la scheda", "a");
	await press(page, "Apri", "dialog button");
	await page.waitForFunction(() => !document.querySelector("dialog[open]"));
	expect(await calls(page, "open_link")).toHaveLength(1);
	await sleep(200);
	await page.goBack();
	await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Vera");
	await page.done();
}, 30_000);

test.each([
	["done", "Risposta completata"],
	["stopped", "Risposta interrotta"],
	["failed", "Risposta non riuscita"],
])(
	"an answer that ends %s is told as such, also with a message waiting after it",
	async (how, sentence) => {
		const page = await open({ state: world({ connection: "offline" }) });
		await openTalk(page, "Visita al cantiere");
		await page.evaluate((m) => window.core.add("c2", m), theirs("m9", "Controllo", "writing"));
		await page.waitForSelector('[data-message="m9"]');
		await page.evaluate((m) => window.core.add("c2", m), mine("m10", "Aspetta", "waiting"));
		await page.waitForSelector('[data-message="m10"]');
		await page.evaluate((how) => window.core.put("c2", "m9", { state: { over: how } }), how);
		await announced(page, sentence);
		await page.done();
	},
	30_000,
);

describe("what appears by itself is told to a screen reader", () => {
	test("a text that is too long", async () => {
		const page = await open({ state: world(), longest: 4 });
		await openTalk(page, "Visita al cantiere");
		await page.type("textarea", "abcdef");
		// Said when it appears, not again at each key after it.
		await announced(page, "Troppo lungo: togli almeno 1 carattere per inviarlo.");
		await page.done();
	}, 30_000);

	test("messages being fetched", async () => {
		const page = await open({
			state: world({ conversations: [{ ...talk("c3", "Lunga"), behind: true }], messages: { c3: [] } }),
		});
		await openTalk(page, "Lunga");
		await announced(page, "Sto recuperando i messaggi…");
		await page.done();
	}, 30_000);
});

test("a conversation that cannot be read says so", async () => {
	const page = await open({ state: world(), unreadable: true });
	await openTalk(page, "Visita al cantiere");
	await has(page, "non si può leggere dalla copia sul dispositivo");
	await page.done();
}, 30_000);

describe("older messages being built", () => {
	const state = (count: number) => ({ conversations: [talk("c3", "Lunga")], messages: { c3: long(count) } });
	/** Gives the page one piece of idle time, if it asked for it. */
	const idle = () => {
		const queue = (window as unknown as { idle: (((deadline: unknown) => void) | undefined)[] }).idle;
		const work = queue.findLast(Boolean);
		queue.length = 0;
		work?.({});
		return !!work;
	};

	test("do not send back to the end who has just scrolled up", async () => {
		const page = await open({ state: state(600), idle: true });
		await openTalk(page, "Lunga");
		await frames(page);
		// Scrolled and, before the browser has said so, more of the conversation is built.
		await page.$eval(scroller, (e) => {
			e.scrollTop -= 400;
		});
		await page.evaluate(idle);
		await frames(page, 6);
		expect(await distance(page)).toBeGreaterThan(300);
		await page.done();
	}, 30_000);

	test("are built in larger pieces the longer the conversation is", async () => {
		const page = await open({ state: state(3000), idle: true });
		await openTalk(page, "Lunga");
		const pieces = await page.evaluate(async () => {
			const queue = (window as unknown as { idle: (((deadline: unknown) => void) | undefined)[] }).idle;
			let pieces = 0;
			while (document.querySelectorAll("[data-message]").length < 3000) {
				const work = queue.findLast(Boolean);
				queue.length = 0;
				if (work) {
					pieces++;
					work({});
				}
				await new Promise((resolve) => setTimeout(resolve));
			}
			return pieces;
		});
		// A hundred and twenty groups: one at a time would be as many pieces.
		expect(pieces).toBeLessThan(70);
		await page.done();
	}, 120_000);
});

describe("a second look", () => {
	test("what was begun in a conversation that was not started comes back with it", async () => {
		const conversation = "c7";
		const page = await open({
			state: world({
				drafts: { c7: "e le maniglie nere" },
				returned: [
					{
						asked: { kind: "conversation", conversation },
						conversation,
						text: "Preventivo cucina",
						why: "not_allowed",
					},
					{
						asked: { kind: "message", conversation, message: "r2" },
						conversation,
						text: "Preventivo cucina per Giulia Conti",
						why: "not_allowed",
					},
				],
			}),
		});
		await press(page, "Scrivi di nuovo");
		await page.waitForFunction(
			() => document.querySelector("textarea")?.value === "Preventivo cucina per Giulia Conti\ne le maniglie nere",
		);
		await page.done();
	}, 30_000);

	test("a note that changes is told again", async () => {
		const page = await open({ state: world(), longest: 20, fails: { say: "storage" } });
		await openTalk(page, "Visita al cantiere");
		await page.type("textarea", "a".repeat(19));
		await announced(page, "Vicino alla lunghezza massima di un messaggio.");
		await page.keyboard.press("Enter");
		await announced(page, "Il messaggio non è stato salvato sul dispositivo. Riprova.");
		await page.done();
	}, 30_000);

	test("back in the header works after the app is loaded again with an address on show", async () => {
		const page = await open({ state: world() }, { width: 390 });
		await openTalk(page, "Catalogo di primavera");
		await press(page, "la scheda", "a");
		await page.waitForSelector("dialog[open]");
		await page.reload({ waitUntil: "networkidle0" });
		await page.waitForSelector('[data-message="m2"]');
		await press(page, "Indietro");
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Vera");
		await page.done();
	}, 30_000);

	test("lists inside lists too deep are shown as written, with nothing logged", async () => {
		const deep = `${"- ".repeat(600)}in fondo`;
		const page = await open({ state: world({ messages: { c2: [theirs("m1", deep)] } }) });
		await openTalk(page, "Visita al cantiere");
		await has(page, "Questo messaggio è troppo complesso da formattare");
		await page.done();
	}, 30_000);

	test("the screen of a new conversation asks once, in its field", async () => {
		const page = await open();
		expect(await page.$eval("textarea", (e) => e.placeholder)).toBe("Cosa posso fare per te?");
		expect((await text(page)).split("Cosa posso fare per te?")).toHaveLength(1);
		await page.done();
	}, 30_000);
});

// ---- Accessibility, both languages and themes, both widths, larger text.

/** Every screen the app has, each reached the way a person reaches it. */
const SCREENS: Record<string, { seed: Seeded; go?(page: Page, lang: "it" | "en"): Promise<void> }> = {
	"new-and-list": { seed: { state: world({ drafts: { c2: "Domanda" } }) } },
	empty: { seed: { state: {} } },
	conversation: { seed: { state: world() }, go: (page) => openTalk(page, "Catalogo di primavera") },
	"link-asked": {
		seed: { state: world() },
		async go(page) {
			await openTalk(page, "Catalogo di primavera");
			await press(page, "la scheda", "a");
			await page.waitForSelector("dialog[open]");
		},
	},
	"writing-answer": {
		seed: {
			state: world({
				messages: { c2: [mine("m3", "Quando passa Paolo Greco?"), theirs("m4", "Guardo l'agenda", "writing")] },
			}),
		},
		go: (page) => openTalk(page, "Visita al cantiere"),
	},
	"offline-waiting": {
		seed: {
			state: world({
				connection: "offline",
				messages: { c2: [theirs("m4", "Giovedì alle 10."), mine("m5", "Confermo", "waiting")] },
			}),
		},
		go: (page) => openTalk(page, "Visita al cantiere"),
	},
	refused: {
		seed: {
			state: world({
				returned: [
					{
						asked: { kind: "message", conversation: "c2", message: "r1" },
						conversation: "c2",
						text: "Sposta la visita a venerdì",
						why: "too_long",
					},
					{
						asked: { kind: "conversation", conversation: "c7" },
						conversation: "c7",
						text: "Preventivo cucina",
						why: "not_allowed",
					},
				],
			}),
		},
		go: (page) => openTalk(page, "Visita al cantiere"),
	},
	"two-spaces": {
		seed: {
			state: world({
				spaces: [
					{ id: "s1", kind: "personal", name: "Luca", role: "owner" },
					{ id: "s2", kind: "team", name: "Studio Nord", role: "member" },
				],
				conversations: [talk("c1", "Ferie di Luca Ferri"), talk("c9", "Sito dello studio", NOW - 5, "s2")],
			}),
		},
	},
	"scrolled-up": {
		seed: { state: { conversations: [talk("c3", "Lunga")], messages: { c3: long(60) } } },
		async go(page) {
			await openTalk(page, "Lunga");
			await page.$eval(scroller, (e) => e.scrollBy(0, -600));
			await page.waitForFunction(() => /Vai alla fine|Go to the end/.test(document.body.innerText));
		},
	},
	"too-complex": {
		seed: {
			state: world({
				messages: {
					c2: [mine("m3", "Mandami tutto"), theirs("m4", "- una voce dell'inventario\n".repeat(3000))],
				},
			}),
		},
		go: (page) => openTalk(page, "Visita al cantiere"),
	},
	"too-many-devices": {
		seed: { state: world({ connection: "too_many_devices" }) },
		go: (page) => openTalk(page, "Visita al cantiere"),
	},
	"in-use": { seed: { fails: { watch_list: "in_use", watch_connection: "in_use", drafts: "in_use" } } },
	"signed-out": { seed: { fails: { watch_list: "signed_out", watch_connection: "signed_out", drafts: "signed_out" } } },
};

async function show(name: string, shown: Shown) {
	const screen = SCREENS[name] as (typeof SCREENS)[string];
	const page = await open(screen.seed, shown);
	await screen.go?.(page, shown.lang ?? "it");
	await frames(page);
	await settle(page);
	return page;
}

const VARIANTS = (["it", "en"] as const).flatMap((lang) =>
	(["light", "dark"] as const).flatMap((theme) => [390, 1280].map((width) => ({ lang, theme, width }))),
);

describe("every screen", () => {
	test.each(VARIANTS)(
		"has no accessibility violation, in $lang, $theme, at $width px",
		async (shown) => {
			for (const name of Object.keys(SCREENS)) {
				// What a test presses is named in Italian.
				if (shown.lang === "en" && name === "link-asked") continue;
				const page = await show(name, shown);
				await page.evaluate(axe.source);
				const found = await page.evaluate(async () => {
					const result = await window.axe.run(document);
					return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
				});
				expect(found, name).toEqual([]);
				await page.done();
			}
		},
		120_000,
	);

	test.each([
		["it", 390],
		["en", 390],
		["it", 1280],
		["en", 1280],
	] as const)(
		"fits with the text half as large again, in %s at %i px, in one column",
		async (lang, width) => {
			for (const name of Object.keys(SCREENS)) {
				if (lang === "en" && name === "link-asked") continue;
				const page = await show(name, { lang, width });
				await page.addStyleTag({ content: ":root { font-size: 150%; }" });
				await frames(page);
				await settle(page);
				const wrong = await page.evaluate(() => {
					const found: string[] = [];
					if (document.documentElement.scrollWidth > innerWidth) found.push("the page scrolls sideways");
					for (const e of document.querySelectorAll<HTMLElement>("button, label, h2, h3, p, strong")) {
						if (!e.offsetParent || e.matches(".unseen") || e.closest("pre, table")) continue;
						const box = e.getBoundingClientRect();
						if (e.scrollWidth > e.clientWidth + 1 && e.clientWidth > 0) found.push(`cut: ${e.textContent}`);
						if (box.right > innerWidth + 1 || box.left < -1) found.push(`off the screen: ${e.textContent}`);
					}
					// What is written in and pressed to send stays on the screen.
					const field = document.querySelector("textarea")?.getBoundingClientRect();
					if (field && (field.bottom > innerHeight || field.top < 0)) found.push("the field is off the screen");
					const [list, stage] = [...document.querySelectorAll<HTMLElement>("nav, main")];
					if (list?.offsetParent && stage && list.tagName === "NAV") {
						if (Math.abs(list.getBoundingClientRect().x - stage.getBoundingClientRect().x) > 1)
							found.push("two columns");
					}
					return found;
				});
				expect(wrong, name).toEqual([]);
				await page.done();
			}
		},
		120_000,
	);

	test.each(["it", "en"] as const)(
		"can be hit with a finger on a phone, in %s",
		async (lang) => {
			for (const name of Object.keys(SCREENS)) {
				if (lang === "en" && name === "link-asked") continue;
				const page = await show(name, { lang, width: 390 });
				const small = await page.evaluate(() =>
					[...document.querySelectorAll<HTMLElement>("button, textarea, fieldset label")]
						.filter((e) => e.offsetParent)
						.map((e) => ({ name: e.getAttribute("aria-label") ?? e.textContent, box: e.getBoundingClientRect() }))
						.filter(({ box }) => box.width < 43.5 || box.height < 43.5)
						.map(({ name, box }) => `${name} ${box.width}x${box.height}`),
				);
				expect(small, name).toEqual([]);
				await page.done();
			}
		},
		120_000,
	);
});

// ---- How it scrolls on a slow phone. `VERA_MEASURE=1` measures the built app and prints the numbers.

type Measured = { frames: number; median: number; p95: number; worst: number; late: number; longestTask: number };

/** Every picture and every task from now until it is called. */
const watchFrames = async (page: Page) => {
	await page.evaluate(() => {
		const times: number[] = [];
		const tasks: number[] = [];
		const observer = new PerformanceObserver((list) => {
			for (const entry of list.getEntries()) tasks.push(entry.duration);
		});
		observer.observe({ type: "longtask" });
		let running = true;
		const frame = (now: number) => {
			times.push(now);
			if (running) requestAnimationFrame(frame);
		};
		requestAnimationFrame(frame);
		(window as unknown as { stop(): Measured }).stop = () => {
			running = false;
			for (const entry of observer.takeRecords()) tasks.push(entry.duration);
			observer.disconnect();
			const gaps = times.slice(1).map((time, i) => time - (times[i] as number));
			gaps.sort((a, b) => a - b);
			const at = (share: number) => Math.round(gaps[Math.floor((gaps.length - 1) * share)] ?? 0);
			return {
				frames: gaps.length,
				median: at(0.5),
				p95: at(0.95),
				worst: at(1),
				late: gaps.filter((gap) => gap > 25).length,
				longestTask: Math.round(Math.max(0, ...tasks)),
			};
		};
	});
	return () => page.evaluate(() => (window as unknown as { stop(): Measured }).stop());
};

const say = (what: string, numbers: Measured) => process.stdout.write(`${what} ${JSON.stringify(numbers)}\n`);

test.runIf(process.env.VERA_MEASURE)(
	"measures ten thousand events on a slowed processor",
	async () => {
		const root = fileURLToPath(new URL("..", import.meta.url));
		await build({ root, logLevel: "error" });
		const built = await preview({ root, logLevel: "error", preview: { host: "127.0.0.1", port: 0 } });
		const dev = address;
		address = built.resolvedUrls?.local[0] as string;
		try {
			for (const slowed of [4, 6]) {
				const messages = [...long(5999), theirs("w", "Ci sono.", "writing")];
				const page = await open(
					{ state: { conversations: [talk("c3", "Lunga")], messages: { c3: messages } } },
					{ width: 390, height: 844 },
				);
				const session = await page.createCDPSession();
				await session.send("Emulation.setCPUThrottlingRate", { rate: slowed });
				const opening = await watchFrames(page);
				const began = Date.now();
				await openTalk(page, "Lunga");
				await page.waitForSelector('[data-message="w"]');
				const shown = Date.now() - began;
				await page.waitForFunction(() => document.querySelectorAll("[data-message]").length === 6000, {
					timeout: 120_000,
				});
				const whole = Date.now() - began;
				say(`x${slowed} shown in ${shown} ms, all 6000 messages in ${whole} ms`, await opening());

				const streaming = await watchFrames(page);
				for (let i = 0; i < 60; i++) {
					await page.evaluate(() => window.core.grow("c3", "w", " ancora qualche parola sul catalogo."));
					await sleep(30);
				}
				say(`x${slowed} an answer growing at the end`, await streaming());

				const scrolling = await watchFrames(page);
				for (const yDistance of [6000, 6000, 6000, -9000, 6000])
					await session.send("Input.synthesizeScrollGesture", {
						x: 195,
						y: 400,
						yDistance,
						speed: 4000,
						gestureSourceType: "touch",
					});
				const scrolled = await scrolling();
				const moved = await distance(page);
				say(`x${slowed} scrolling ${moved} px up`, scrolled);
				expect(moved).toBeGreaterThan(5000);
				await page.done();
			}
		} finally {
			address = dev;
			await built.close();
		}
	},
	600_000,
);

// ---- Pictures, to be looked at. `VERA_PICTURES=<folder>` writes them.

test.runIf(process.env.VERA_PICTURES)(
	"takes a picture of every screen",
	async () => {
		const folder = process.env.VERA_PICTURES as string;
		mkdirSync(folder, { recursive: true });
		for (const shown of VARIANTS)
			for (const name of Object.keys(SCREENS)) {
				if (shown.lang === "en" && name === "link-asked") continue;
				const page = await show(name, shown);
				const file = `${name}-${shown.lang}-${shown.width}-${shown.theme}.png`;
				await page.screenshot({ path: join(folder, file) as `${string}.png` });
				await page.done();
			}
		for (const width of [390, 1280]) {
			const page = await show("conversation", { width });
			await page.addStyleTag({ content: ":root { font-size: 150%; }" });
			await frames(page);
			await page.screenshot({ path: join(folder, `conversation-large-text-it-${width}-light.png`) as `${string}.png` });
			await page.done();
		}
	},
	600_000,
);
