// @vitest-environment node
// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* No wait is still. Every known waiting state of the app is brought up and looked at twice, a while apart: what says
   that something is going on must have changed, also with less motion. */
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "puppeteer-core";
import { describe, expect, test } from "vitest";
import {
	atWork,
	beside,
	did,
	ELIA,
	has,
	mine,
	open,
	openTalk,
	PORTATILE,
	permission,
	press,
	type Seeded,
	serveApp,
	step,
	talk,
	theirs,
	working,
	world,
} from "../test/harness";

serveApp();

// ---- Looking twice.

/** The marks and shapes that are on the screen within `within`, each seen to change. */
async function moves(page: Page, within = "body") {
	const found = await page.waitForSelector(`${within} [data-wait]`, { visible: true });
	await found?.evaluate((e) => e.scrollIntoView({ block: "center" }));
	const all = await page.$$(`${within} [data-wait]`);
	let seen = 0;
	for (const one of all) {
		if (!(await one.isVisible()) || !(await one.isIntersectingViewport())) continue;
		seen++;
		// Three looks: two alone could fall on either side of a turn of the beat, and be alike.
		const looks: Buffer[] = [];
		for (let look = 0; look < 3; look++) {
			if (look) await sleep(370);
			// Of the window as it is: taken beyond it, headless Chrome may answer twice with one frame.
			looks.push(Buffer.from(await one.screenshot({ captureBeyondViewport: false })));
		}
		const [first, ...rest] = looks as [Buffer, ...Buffer[]];
		const where = await one.evaluate((e) => e.parentElement?.outerHTML.slice(0, 160));
		expect(
			rest.some((other) => !other.equals(first)),
			`still: ${where}`,
		).toBe(true);
	}
	expect(seen, `nothing says that ${within} waits`).toBeGreaterThan(0);
}

// ---- The states.

const settings = async (page: Page, name?: string) => {
	await press(page, "Il tuo menu");
	await page.click("[role=menu] button:last-child");
	await page.waitForSelector("[data-settings-pages]");
	if (name) await press(page, name, "[data-settings-pages] button");
};
const row = (page: Page, title: string) =>
	page.evaluate((title) => {
		const found = [...document.querySelectorAll<HTMLElement>("[data-list] li button")];
		found.find((b) => b.textContent?.includes(title))?.click();
	}, title);

const team = { agents: [ELIA], computers: [PORTATILE] };
const signIn = (more: object) => ({
	sign_in: {
		id: "s1",
		way: "anthropic",
		provider: "anthropic",
		replaces: null,
		version: 0,
		status: "working",
		show: null,
		ask: null,
		paste: false,
		rejected: false,
		progress: null,
		error: null,
		account: null,
	},
	offline: false,
	listening: false,
	...more,
});
const computer = (page: Page) => press(page, "Collega");
const alone = { team: { agents: [], computers: [] }, here: "not_connected" };
const request = { cut: null, step: "s1" };

type State = {
	seed?: Seeded;
	/** What says the page is there, where the wait is for the app itself. */
	ready?: string;
	go?(page: Page): Promise<unknown>;
	/** Where the wait is looked for. */
	within?: string;
};

const STATES: Record<string, State> = {
	"the app opening, before it knows who is here": {
		seed: { state: world(), silent: ["watch_access"] },
		ready: "#root > div",
	},
	"the app opening, before it has the list": {
		seed: { state: world(), silent: ["watch_list"] },
		ready: "#root > div",
	},
	"a conversation arriving": {
		seed: { state: world(), silent: ["watch_conversation"] },
		go: (page) => row(page, "Catalogo di primavera"),
		within: "main",
	},
	"the chat with an agent being made": {
		seed: { state: world({ team }), silent: ["chat"] },
		go: (page) => page.click(`header [data-agent="a1"]`),
		within: "main",
	},
	"the card of a request arriving on Today": {
		seed: {
			state: atWork([], beside(), {
				conversations: [{ ...talk("c1", "Catalogo"), agent: "a1", stands: "asks" }],
			}),
			silent: ["watch_work"],
		},
		within: "main",
	},
	"devices being read": {
		seed: { state: world(), silent: ["devices"] },
		go: (page) => settings(page, "Dispositivi"),
		within: "main",
	},
	"the account being read": {
		seed: { state: world(), silent: ["account"] },
		go: (page) => settings(page, "Accesso"),
		within: "main",
	},
	"the permissions being read": {
		seed: { state: world(), silent: ["permissions"] },
		go: (page) => settings(page, "Permessi"),
		within: "main",
	},
	"the connection lost": { seed: { state: world({ connection: "offline" }) }, within: "header" },
	"the connection being made": { seed: { state: world({ connection: "connecting" }) }, within: "header" },
	"an agent thinking": {
		seed: {
			state: atWork([], working({ now: { computer: PORTATILE, working: true, doing: null, helpers: [] } })),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
		within: "main",
	},
	"a tool running": {
		seed: { state: atWork([step("m2", "s1", "Controllo le prove", null)], working()) },
		go: (page) => openTalk(page, "Catalogo di primavera"),
		within: "main [aria-expanded]",
	},
	"a helper at work": {
		seed: {
			state: atWork(
				[did("m2", { did: "helper", helper: "h1", kind: "task", about: "Cerca le foto", state: "working" })],
				working(),
			),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
		within: "main ul",
	},
	"a job at work, in the list": { seed: { state: atWork([], working()) }, within: "[data-list]" },
	"an answer being written": {
		seed: { state: world({ messages: { c2: [theirs("m9", "Controllo", "writing")] } }) },
		go: (page) => openTalk(page, "Visita al cantiere"),
		within: "main [data-message]",
	},
	"a message waiting to leave": {
		seed: { state: world({ connection: "offline", messages: { c2: [mine("m9", "Arrivo", "waiting")] } }) },
		go: (page) => openTalk(page, "Visita al cantiere"),
		within: "main [data-message]",
	},
	"a message the agent has not read": {
		seed: { state: atWork([], working({ pending: [{ message: "m1", later: false, held: false }] })) },
		go: (page) => openTalk(page, "Catalogo di primavera"),
		within: "main [data-message]",
	},
	"a message leaving": {
		seed: { state: world(), slow: { say: 60_000 } },
		go: async (page) => {
			await openTalk(page, "Visita al cantiere");
			await page.type("textarea", "Arrivo");
			await page.keyboard.press("Enter");
		},
		within: 'button[aria-label="Invia"]',
	},
	"a work being stopped": {
		seed: { state: atWork([], working()) },
		go: async (page) => {
			await openTalk(page, "Catalogo di primavera");
			await press(page, "Ferma il lavoro");
		},
		within: "main",
	},
	"a yes on its way": {
		seed: { state: atWork([permission("m2", "r1", request)], working()) },
		go: async (page) => {
			await openTalk(page, "Catalogo di primavera");
			await page.waitForSelector("[data-request] footer");
			// A card that has just come does not take a press.
			await sleep(700);
			await press(page, "Esegui", "[data-request] button");
		},
		within: "[data-request]",
	},
	"an agent being made": {
		seed: { state: world(), slow: { create_agent: 60_000 } },
		go: async (page) => {
			await press(page, "Nuovo agente");
			await page.type("main form input[type=text]", "Ada");
			await press(page, "Crea Ada");
		},
		within: "main form",
	},
	"a computer being looked for by its code": {
		seed: { state: world(), silent: ["look_computer"] },
		go: async (page) => {
			await settings(page, "Dispositivi");
			await page.type("section[aria-labelledby=join] input", "ABCD");
			await page.keyboard.press("Enter");
		},
		within: "section[aria-labelledby=join]",
	},
	"this computer being connected": {
		seed: { state: world(alone) },
		go: computer,
		within: "main",
	},
	"the engine being downloaded, of no known size": {
		seed: { state: world(alone) },
		go: async (page) => {
			await computer(page);
			await page.evaluate(() => window.core.connecting({ is: "downloading", done: 5, whole: null }));
			// No bar: a share of an unknown whole would be made up.
			await page.waitForFunction(() => !document.querySelector("progress"));
		},
		within: "main",
	},
	"a folder being looked at": {
		seed: {
			state: world({
				team,
				here: "connected",
				local: { id: PORTATILE.id, folders: [] },
			}),
			silent: ["pick_folder"],
		},
		go: async (page) => {
			await press(page, "Nuovo lavoro", "nav button");
			await page.click("button[aria-label='Lavora in una cartella']");
			await press(page, "Nuova cartella", "[role=menuitem], [role=menuitemradio]");
		},
		within: "main",
	},
	"an account being connected": {
		seed: { state: world({ accounts: [], providers: [], signIns: [signIn({})] }) },
		go: (page) => settings(page),
		within: "section[aria-labelledby=connecting]",
	},
	"the server's page being opened": {
		seed: { state: world(), silent: ["open_ways"] },
		go: async (page) => {
			await settings(page, "Accesso");
			await has(page, "luca@example.com");
			await press(page, "Gestisci nel browser");
		},
		within: "main",
	},
	"a device being signed out": {
		seed: {
			state: world({
				todo: {
					pending: [{ todo: { what: "sign_out", device: "d2", name: "iPhone" }, failed: null, running: true }],
					kept: 0,
				},
			}),
		},
		go: (page) => settings(page, "Dispositivi"),
		within: "main",
	},
};

describe.each(["no-preference", "reduce"])("with motion %s", (motion) => {
	test.each(Object.keys(STATES))(
		"is not still: %s",
		async (name) => {
			const state = STATES[name] as State;
			const page = await open(state.seed, {
				...(state.ready ? { ready: state.ready } : {}),
				before: (page) => page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: motion }]),
			});
			await state.go?.(page);
			await moves(page, state.within);
			await page.done();
		},
		30_000,
	);
});

// ---- The rhythm.

/** Everything that says "wait" on the page of settings from now on, and for how long it was on the screen. */
const watch = (page: Page) =>
	page.evaluate(() => {
		const seen: { from: number; to?: number }[] = [];
		Object.assign(window, { waits: seen });
		let on: { from: number; to?: number } | undefined;
		new MutationObserver(() => {
			const there = !!document.querySelector("main [data-wait]");
			if (there && !on) {
				on = { from: performance.now() };
				seen.push(on);
			}
			if (!there && on) {
				on.to = performance.now();
				on = undefined;
			}
		}).observe(document.body, { subtree: true, childList: true });
	});
const waits = (page: Page) =>
	page.evaluate(() => (window as unknown as { waits: { from: number; to?: number }[] }).waits);

/** The devices page, read in `slow` milliseconds. */
const devices = async (slow: number) => {
	const page = await open({ state: world(), slow: { devices: slow } });
	await settings(page);
	await watch(page);
	await press(page, "Dispositivi", "[data-settings-pages] button");
	await has(page, "iPhone");
	return page;
};

test("a short wait shows nothing, and one that is shown does not flash", async () => {
	const short = await devices(40);
	expect(await waits(short)).toEqual([]);
	await short.done();
	// Read a moment after the shapes came up: they stay their least time.
	const long = await devices(280);
	const [shown, ...more] = await waits(long);
	expect(more).toEqual([]);
	expect((shown?.to ?? 0) - (shown?.from ?? 0)).toBeGreaterThan(450);
	await long.done();
}, 30_000);

test("a wait that goes on says so, and offers the way out", async () => {
	const page = await open({ state: world(), silent: ["watch_list"] }, { ready: "#root > div" });
	await has(page, "Sta impiegando più del solito.");
	expect(await page.evaluate(() => document.querySelector("#root button")?.textContent)).toBe("Riprova");
	await page.done();
}, 30_000);

test("the shapes of the start stay from the first wait to the second", async () => {
	const page = await open(
		{ state: world(), slow: { watch_access: 400, limits: 900 } },
		{
			ready: "#root",
			before: async (page) => {
				await page.evaluateOnNewDocument(`
					window.gaps = [];
					let was = false;
					new MutationObserver(() => {
						const now = !!document.querySelector("#root [data-of=page]");
						if (now !== was) window.gaps.push([now, !!document.querySelector("main")]);
						was = now;
					}).observe(document, { subtree: true, childList: true });
				`);
			},
		},
	);
	await page.waitForSelector("main");
	// Up once, and down only when the app is there.
	expect(await page.evaluate(() => (window as unknown as { gaps: unknown }).gaps)).toEqual([
		[true, false],
		[false, true],
	]);
	await page.done();
}, 30_000);
