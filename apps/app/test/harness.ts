// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* The app, built, in a real browser, the installed Chrome, with the core stood in at `invoke` (`core.js`). What its
   tests share. `VERA_SLOW=<n>` runs them with the processor n times slower. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type axe from "axe-core";
import puppeteer, { type Browser, type ElementHandle, type Page } from "puppeteer-core";
import { build, type PluginOption, type PreviewServer, preview } from "vite";
import { afterAll, beforeAll, expect } from "vitest";

declare global {
	interface Window {
		axe: typeof axe;
		__bridge(command: string, args: object): Promise<{ ok: unknown[]; err?: string }>;
		__seed: Seeded;
		core: {
			state: {
				drafts: Record<string, string>;
				attached: Record<string, { id: string; name: string }[]>;
				messages: Record<string, unknown[]>;
				conversations: unknown[];
				pick?: unknown;
			};
			calls: [string, Record<string, unknown>][];
			access(now: object): void;
			connection(now: string): void;
			sendAll(): void;
			add(conversation: string, ...messages: unknown[]): void;
			grow(conversation: string, message: string, text: string): void;
			put(conversation: string, message: string, change: object): void;
			work(conversation: string, work: unknown[], standing?: object): void;
			team(team: object): void;
			connecting(now: object): void;
			list(change: object): void;
			gone(conversation: string): void;
			signIns(signIns: object[]): void;
		};
	}
}

const stand = readFileSync(new URL("./core.js", import.meta.url), "utf8");

let server: PreviewServer;
let browser: Browser;
let address: string;

/** Builds the app once for the file that calls it, and serves it to a browser of its own. */
export function serveApp(args: string[] = [], plugins: PluginOption[] = []) {
	const built = mkdtempSync(join(tmpdir(), "vera-app-"));
	beforeAll(async () => {
		const root = fileURLToPath(new URL("..", import.meta.url));
		await build({ root, logLevel: "error", plugins, build: { outDir: built, emptyOutDir: true } });
		server = await preview({
			root,
			logLevel: "error",
			build: { outDir: built },
			preview: { host: "127.0.0.1", port: 0 },
		});
		address = server.resolvedUrls?.local[0] as string;
		// A desktop with a mouse: a machine with none, as a server is, is taken for one without a keyboard at hand.
		const mouse =
			"--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2";
		browser = await puppeteer.launch({ channel: "chrome", args: ["--no-sandbox", mouse, ...args] });
	}, 120_000);
	afterAll(async () => {
		await browser?.close();
		await server?.close();
		rmSync(built, { recursive: true, force: true });
	});
}

// ---- What the world holds.

export type Seeded = {
	state?: object;
	silent?: string[];
	fails?: Record<string, string>;
	/** Commands the server refuses, and why: the core keeps them as not done. */
	refuse?: Record<string, string>;
	slow?: Record<string, number>;
	longest?: number;
	idle?: boolean;
	unreadable?: boolean;
	/** The model commands go to a real core outside the page, at `window.__bridge`. */
	bridge?: boolean;
	/** The bytes of the files of the conversations, by their id, in base64. */
	contents?: Record<string, string>;
};
export type Said = {
	id: string;
	author: { kind: string; id: string };
	at: number;
	text: string;
	state: unknown;
	files: unknown[];
	sending: number | null;
};

export const NOW = Date.now();
export const DONE = { over: "done" };
export const mine = (id: string, text: string, state: unknown = DONE): Said => ({
	id,
	author: { kind: "person", id: "luca" },
	at: NOW,
	text,
	state,
	files: [],
	sending: null,
});
export const theirs = (id: string, text: string, state: unknown = DONE): Said => ({
	id,
	author: { kind: "agent", id: "a1" },
	at: NOW,
	text,
	state,
	files: [],
	sending: null,
});
export const talk = (id: string, title: string, at = NOW, space = "s1") => ({
	id,
	space,
	title,
	reach: "private",
	last: 2,
	at,
});

export const RICH = `Ecco il **riepilogo** per il cliente, con [la scheda](https://example.com/scheda?a=1&b=2) e www.example.com.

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

export const world = (more: object = {}) => ({
	conversations: [talk("c1", "Catalogo di primavera"), talk("c2", "Visita al cantiere", NOW - 90_000_000)],
	messages: {
		c1: [mine("m1", "Prepara il riepilogo per Sara Riva"), theirs("m2", RICH)],
		c2: [mine("m3", "Quando passa Paolo Greco?"), theirs("m4", "Giovedì alle 10.")],
	},
	...more,
});

// ---- An agent at work.

export const ELIA = { id: "a1", name: "Elia", look: { colour: "coral", character: "shell" }, space: null };
export const ADA = { id: "a2", name: "Ada", look: { colour: "yellow", character: "pebble" }, space: null };
export const PORTATILE = { id: "k1", name: "Portatile", on: true, waiting: false, since: NOW - 60_000, missing: null };

let numbered = 0;
/** One thing the agent did, after the message named. */
export const did = (after: string | null, what: object) => ({ n: ++numbered, at: NOW, after, ...what });
export const step = (after: string, id: string, intent: string | null, ok: boolean | null, more = false) =>
	did(after, {
		did: "step",
		step: id,
		tool: "bash",
		intent,
		input: `{"command":"pnpm test --filter ${id}"}`,
		more,
		result: ok === null ? null : { ok, output: ok ? "12 passed" : "1 failed", more },
	});
export const permission = (after: string, request: string, more: object = {}) =>
	did(after, {
		did: "request",
		request,
		ask: {
			kind: "permission",
			step: null,
			call: "bash",
			input: '{"command":"pnpm publish --filter catalogo"}',
			reaches: [],
			lasts: null,
			cut: null,
			why: null,
			same: null,
			renews: false,
			...more,
		},
		closed: null,
	});
export const question = (after: string, request: string) =>
	did(after, {
		did: "request",
		request,
		ask: {
			kind: "question",
			questions: [
				{
					id: "q1",
					text: "Quando pubblichiamo il catalogo?",
					header: null,
					options: [
						{ label: "Il 2 marzo", description: "È un lunedì e Sara Riva lo aspetta" },
						{ label: "Il 19 marzo", description: null },
					],
					multi: false,
					recommended: 0,
				},
			],
		},
		closed: null,
	});
export const beside = (more: object = {}) => ({
	pending: [],
	never_read: [],
	aside: [],
	behind: [],
	now: { computer: PORTATILE, without: null, working: false, doing: null, helpers: [] },
	sending: [],
	refused: [],
	...more,
});
export const working = (more: object = {}) =>
	beside({
		now: {
			computer: PORTATILE,
			without: null,
			working: true,
			doing: { tool: "bash", intent: "Controllo le prove" },
			helpers: [],
		},
		...more,
	});

/** A world where Elia works in the first conversation. */
export const atWork = (work: unknown[], standing: object = beside(), more: object = {}) =>
	world({
		team: { agents: [ELIA, ADA], computers: [PORTATILE] },
		conversations: [
			{ ...talk("c1", "Catalogo di primavera"), agent: "a1", stands: "working" },
			{ ...talk("c2", "Visita al cantiere", NOW - 90_000_000), agent: "a2", stands: "asks" },
		],
		messages: {
			c1: [mine("m1", "Prepara il catalogo"), theirs("m2", "Guardo i file e preparo le pagine.")],
			c2: [mine("m3", "Quando passa Paolo Greco?"), theirs("m4", "Giovedì alle 10.")],
		},
		work: { c1: work },
		standing: { c1: standing },
		...more,
	});

// ---- Opening the app.

export type Shown = {
	lang?: "it" | "en";
	theme?: "light" | "dark";
	width?: number;
	height?: number;
	phone?: boolean;
	/** What says that the page has something to show, where that is not the app. */
	ready?: string;
	/** Done to the page before it loads. */
	before?(page: Page): Promise<void>;
};

export async function open(seed: Seeded = { state: world() }, shown: Shown = {}) {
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
	const slow = Number(process.env.VERA_SLOW ?? 1);
	if (slow > 1) await (await page.createCDPSession()).send("Emulation.setCPUThrottlingRate", { rate: slow });
	await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: theme }]);
	await page.evaluateOnNewDocument(
		`window.__seed = ${JSON.stringify(seed)};
		Object.defineProperty(navigator, "languages", { get: () => [${JSON.stringify(lang)}] });
		${stand}`,
	);
	await shown.before?.(page);
	await page.goto(address, { waitUntil: "networkidle0" });
	await page.waitForSelector(shown.ready ?? "main");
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

export const settle = (page: Page) =>
	page.evaluate(async () => {
		const ending = document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity);
		await Promise.all(ending.map((a) => a.finished.catch(() => {})));
	});

export const has = (page: Page, text: string) =>
	page.waitForFunction((text) => document.body.innerText.includes(text), {}, text);
export const text = (page: Page) => page.evaluate(() => document.body.innerText);
export const calls = (page: Page, command: string) =>
	page.evaluate((command) => window.core.calls.filter(([name]) => name === command).map(([, args]) => args), command);

export async function press(page: Page, name: string, selector = "button, a, [role=radio], label") {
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
/** Opens a conversation as a person does: its row among the jobs, or, for the chat with an agent, the agent at the top. */
export const openTalk = async (page: Page, title: string) => {
	await page.evaluate((title) => {
		const row = [...document.querySelectorAll<HTMLElement>("[data-list] li button")].find((b) =>
			b.textContent?.includes(title),
		);
		if (row) return row.click();
		const talks = window.core.state.conversations as { title: string; agent?: string }[];
		const agent = talks.find((talk) => talk.title === title)?.agent;
		(document.querySelector(`header [data-agent="${agent}"]`) as HTMLElement).click();
	}, title);
	await page.waitForFunction((title) => document.querySelector("h1")?.textContent === title, {}, title);
	// The messages arrive after the screen: what a test does next is done to them.
	await page.waitForFunction(() => {
		const talk = document.querySelector("main")?.dataset.talk ?? "";
		const held = window.core.state.messages[talk]?.length;
		return !held || window.__seed.unreadable || !!document.querySelector("main [data-message]");
	});
};
export const field = (page: Page) => page.$eval("textarea", (e) => e.value);
export const rows = (page: Page) =>
	page.$$eval("[role=listitem][data-message]", (all) => all.map((row) => (row as HTMLElement).dataset.message));

export const long = (count: number): Said[] =>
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

export const scroller = 'section[aria-label="Messaggi"], section[aria-label="Messages"]';
export const distance = (page: Page) => page.$eval(scroller, (e) => e.scrollHeight - e.clientHeight - e.scrollTop);
/** The first message on the screen and how far from the top of the conversation it is. */
export const reading = (page: Page) =>
	page.$eval(scroller, (e) => {
		const top = e.getBoundingClientRect().top;
		const row = [...e.querySelectorAll<HTMLElement>("[data-message]")].find(
			(r) => r.getBoundingClientRect().bottom > top,
		) as HTMLElement;
		return { id: row.dataset.message as string, top: Math.round(row.getBoundingClientRect().top - top) };
	});
export const frames = (page: Page, n = 3) =>
	page.evaluate(async (n) => {
		for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame);
	}, n);

/** What a screen reader is told, which is not what is on the screen. A wait that begins with it is said after it. */
export const announced = (page: Page, text: string) =>
	page.waitForFunction(
		(text) =>
			[...document.querySelectorAll('body > [role="status"], dialog > [role="status"]')].some(
				(region) => region.textContent === text || region.textContent?.startsWith(`${text} `),
			),
		{},
		text,
	);

/** What the accessibility checker finds wrong. */
export async function violations(page: Page) {
	await settle(page);
	return page.evaluate(async () => {
		const result = await window.axe.run(document);
		return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
	});
}

/** What a finger would miss. */
export const tooSmall = (page: Page) =>
	page.evaluate(() =>
		[...document.querySelectorAll<HTMLElement>("button, textarea, fieldset label:not(.unseen)")]
			.filter((e) => e.offsetParent)
			.map((e) => ({ name: e.getAttribute("aria-label") ?? e.textContent, box: e.getBoundingClientRect() }))
			.filter(({ box }) => box.width < 43.5 || box.height < 43.5)
			.map(({ name, box }) => `${name} ${box.width}x${box.height}`),
	);

/** What does not fit, or stands in two columns. */
export const misfits = (page: Page) =>
	page.evaluate(() => {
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
			if (Math.abs(list.getBoundingClientRect().x - stage.getBoundingClientRect().x) > 1) found.push("two columns");
		}
		return found;
	});

/**
 * Words, faces and controls that are drawn over each other, as pairs. A face counts for the box its drawing takes,
 * which is not the box kept for it if something moved the drawing; words count line by line.
 */
export const covered = (page: Page) =>
	page.evaluate(() => {
		// Under a dialog or an open menu everything is covered, and meant to be.
		const over = document.querySelector("dialog:modal, :popover-open") ?? document.body;
		type Drawn = { of: Element; name: string; box: { left: number; top: number; right: number; bottom: number } };
		const drawn: Drawn[] = [];
		const add = (of: Element, name: string, rect: DOMRect) => {
			// Only what is seen of it: a list cuts what has scrolled out of it.
			const box = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
			for (let up = of.parentElement; up && up !== document.body; up = up.parentElement) {
				const style = getComputedStyle(up);
				if (style.overflowX === "visible" && style.overflowY === "visible") continue;
				const cut = up.getBoundingClientRect();
				box.left = Math.max(box.left, cut.left);
				box.top = Math.max(box.top, cut.top);
				box.right = Math.min(box.right, cut.right);
				box.bottom = Math.min(box.bottom, cut.bottom);
			}
			if (box.right - box.left > 0 && box.bottom - box.top > 0) drawn.push({ of, name, box });
		};
		// What is put over the text on purpose, as the button that jumps to the newest, says so.
		const skipped = (e: Element) =>
			!e.checkVisibility({ contentVisibilityAuto: true, opacityProperty: true, visibilityProperty: true }) ||
			!!e.closest(".unseen, [data-covers]");
		const words = document.createTreeWalker(over, NodeFilter.SHOW_TEXT);
		for (let node = words.nextNode(); node; node = words.nextNode()) {
			const parent = node.parentElement;
			const text = node.textContent?.trim();
			if (!parent || !text || parent.closest("svg, textarea, option") || skipped(parent)) continue;
			const range = document.createRange();
			range.selectNodeContents(node);
			for (const rect of range.getClientRects()) add(parent, text.slice(0, 40), rect);
		}
		for (const e of over.querySelectorAll('button, textarea, input:not([type="radio"], [type="checkbox"])'))
			if (!skipped(e))
				add(e, e.getAttribute("aria-label") ?? e.textContent?.slice(0, 40) ?? e.tagName, e.getBoundingClientRect());
		// The first drawing of a face: the eyelids of a blink are a second one, laid over it.
		for (const e of over.querySelectorAll("[data-lod] > svg:first-of-type"))
			if (!skipped(e))
				add(e, `face ${e.parentElement?.getAttribute("data-character") ?? ""}`, e.getBoundingClientRect());
		const found = new Set<string>();
		for (const [at, a] of drawn.entries())
			for (const b of drawn.slice(at + 1)) {
				if (a.of.contains(b.of) || b.of.contains(a.of)) continue;
				const across = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
				const down = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
				// A line's box and its neighbour's may share a pixel or two.
				if (across > 3 && down > 3)
					found.add(`"${a.name}" is over "${b.name}" at ${Math.round(b.box.left)},${Math.round(b.box.top)}`);
			}
		return [...found];
	});

export const scheme = async (page: Page, theme: "light" | "dark") => {
	await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: theme }]);
	await frames(page);
};
