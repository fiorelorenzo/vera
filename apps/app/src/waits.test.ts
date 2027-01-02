// @vitest-environment node
// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* No wait is still. Every known waiting state of the app is brought up and looked at twice, a while apart: what says
   that something is going on must have changed, also with less motion. */
import { setTimeout as sleep } from "node:timers/promises";
import type { ElementHandle, Page } from "puppeteer-core";
import { describe, expect, test } from "vitest";
import {
	announced,
	atWork,
	beside,
	calls,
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
import { models } from "../test/models";

serveApp();

// ---- Looking twice.

/** The marks or shapes that `mark` names, which are those of one wait and no other, each seen to change. */
async function moves(page: Page, mark: string) {
	const found = await page.waitForSelector(mark, { visible: true });
	await found?.evaluate((e) => e.scrollIntoView({ block: "center" }));
	const all = await page.$$(mark);
	let seen = 0;
	for (const one of all) {
		if (!(await one.isVisible()) || !(await one.isIntersectingViewport())) continue;
		expect(await one.evaluate((e) => e.matches("[data-wait]")), `${mark} is not a mark of a wait`).toBe(true);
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
	expect(seen, `no ${mark} on the screen`).toBeGreaterThan(0);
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
const VIDEO = { id: "v1", name: "Sopralluogo.mov", bytes: 18_000_000, media: "other" };
const PHOTO = { id: "p1", name: "Cantiere.jpg", bytes: 240_000, media: "jpeg" };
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
	/** The mark or shape of this wait, and of no other on the page. */
	mark: string;
};

/** A job that changed a file of its copy, and the ways to its changes. */
const changes = {
	state: atWork([did("m2", { did: "changed", files: 1, added: 1, removed: 0 })], beside(), {
		reviews: {
			c1: {
				review: {
					files: [{ path: "a.ts", from: null, state: "changed", added: 1, removed: 0, content: "text" }],
					unsaved: [],
					more: 0,
					described: null,
					branch: {
						name: "vera/prova",
						into: "main",
						ahead: 1,
						commits: 1,
						commit: "4f2a9c1e",
						squashed: false,
						rewritten: null,
						published: null,
					},
					in_place: false,
				},
				at: 0,
			},
		},
	}),
	region: 'section[aria-label="Modifiche di Elia"]',
	async open(page: Page) {
		await openTalk(page, "Catalogo di primavera");
		await page.click("::-p-xpath(//button[contains(., 'Guarda le modifiche')])");
	},
	async file(page: Page) {
		await changes.open(page);
		const row = await page.waitForSelector(`${changes.region} li > button[aria-expanded]`);
		await row?.click();
	},
};

/** Not in yet: the first screen, on a server or, with an `owner`, on a machine of one's own. */
/* On one's own machine the server offers no account here, so that the name is what is asked. */
const NOTHING = { mail: false, outside: null, finger: null, numbers_sent_to: null };
const out = (access: object, owner?: object) => world({ access, ...(owner ? { owner, entrance: NOTHING } : {}) });
const SIGNED_OUT = { is: "signed_out", note: null, invited: false };
const NEW = { is: "new", suggested: "Luca Ferri" };
/** The line of a wait on the first screen. */
const SAID = "main > div > p > [data-wait]";
const connect = async (page: Page) => {
	await settings(page);
	const tile = await page.waitForSelector("[data-setting=connect] button ::-p-text(Gemini)");
	await tile?.click();
};

const STATES: Record<string, State> = {
	"the first screen asking who is here": {
		seed: { state: out(SIGNED_OUT), silent: ["owner"] },
		mark: SAID,
	},
	"Vera starting on one's own machine": { seed: { state: out(SIGNED_OUT, { is: "starting" }) }, mark: SAID },
	"the browser the person signs in with": { seed: { state: out({ is: "waiting", note: null }) }, mark: SAID },
	"the sign-in being checked": { seed: { state: out({ is: "entering" }) }, mark: SAID },
	"getting in with a name": {
		seed: { state: out(SIGNED_OUT, NEW), silent: ["enter_as_owner"] },
		go: (page) => press(page, "Entra"),
		mark: "main form button[type=submit] > [data-wait]",
	},
	"the model accounts being read": {
		seed: { state: models(), silent: ["model_accounts"] },
		go: (page) => settings(page),
		mark: "main [data-of=rows]",
	},
	"what is left of a plan being read": {
		seed: { state: models(), silent: ["model_usage"] },
		go: (page) => settings(page),
		mark: "main article [data-wait]",
	},
	"a connection being started": {
		seed: { state: models({ signIns: [] }), slow: { start_model_sign_in: 60_000 } },
		go: connect,
		mark: "[data-setting=connect] > div > p > [data-wait]",
	},
	"the app opening, before it knows who is here": {
		seed: { state: world(), silent: ["watch_access"] },
		ready: "#root > div",
		mark: "#root [data-of=page]",
	},
	"the app opening, before it has the list": {
		seed: { state: world(), silent: ["watch_list"] },
		ready: "#root > div",
		mark: "#root [data-of=page]",
	},
	"a conversation arriving": {
		seed: { state: world(), silent: ["watch_conversation"] },
		go: (page) => row(page, "Catalogo di primavera"),
		mark: "main [data-of=messages]",
	},
	"the chat with an agent being made": {
		seed: { state: world({ team }), silent: ["chat"] },
		go: (page) => page.click(`header [data-agent="a1"]`),
		mark: "main [data-of=messages]",
	},
	"the card of a request arriving on Today": {
		seed: {
			state: atWork([], beside(), {
				conversations: [{ ...talk("c1", "Catalogo"), agent: "a1", stands: "asks" }],
			}),
			silent: ["watch_work"],
		},
		mark: "main [data-of=card]",
	},
	"devices being read": {
		seed: { state: world(), silent: ["devices"] },
		go: (page) => settings(page, "Dispositivi"),
		mark: "main [data-of=rows]",
	},
	"the account being read": {
		seed: { state: world(), silent: ["account"] },
		go: (page) => settings(page, "Accesso"),
		mark: "main [data-of=lines]",
	},
	"the permissions being read": {
		seed: { state: world(), silent: ["permissions"] },
		go: (page) => settings(page, "Permessi"),
		mark: "main [data-of=lines]",
	},
	"the connection lost": {
		seed: { state: world({ connection: "offline" }) },
		mark: "header [data-tone=bar] > [data-wait]",
	},
	"the connection being made": {
		seed: { state: world({ connection: "connecting" }) },
		mark: "header [data-tone=bar] > [data-wait]",
	},
	"an agent thinking": {
		seed: {
			state: atWork([], working({ now: { computer: PORTATILE, working: true, doing: null, helpers: [] } })),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
		mark: "main p > span:not([data-state]):not([data-wait]) > [data-wait]",
	},
	"a tool running": {
		seed: { state: atWork([step("m2", "s1", "Controllo le prove", null)], working()) },
		go: (page) => openTalk(page, "Catalogo di primavera"),
		mark: "main button[aria-expanded] > [data-wait]",
	},
	"a helper at work": {
		seed: {
			state: atWork(
				[did("m2", { did: "helper", helper: "h1", kind: "task", about: "Cerca le foto", state: "working" })],
				working(),
			),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
		mark: "main li[data-state=working] small > [data-wait]",
	},
	"a job at work, in the list": { seed: { state: atWork([], working()) }, mark: "[data-list] li [data-wait]" },
	"an answer being written": {
		seed: { state: world({ messages: { c2: [theirs("m9", "Controllo", "writing")] } }) },
		go: (page) => openTalk(page, "Visita al cantiere"),
		mark: "main [data-message=m9] [role=img] > [data-wait]",
	},
	"a message waiting to leave": {
		seed: { state: world({ connection: "offline", messages: { c2: [mine("m9", "Arrivo", "waiting")] } }) },
		go: (page) => openTalk(page, "Visita al cantiere"),
		mark: "main [data-message=m9][data-how=waiting] [data-wait]",
	},
	"a message the agent has not read": {
		seed: { state: atWork([], working({ pending: [{ message: "m1", later: false, held: false }] })) },
		go: (page) => openTalk(page, "Catalogo di primavera"),
		mark: "main [data-mark=pending] [data-wait]",
	},
	"a message leaving": {
		seed: { state: world(), slow: { say: 60_000 } },
		go: async (page) => {
			await openTalk(page, "Visita al cantiere");
			await page.type("textarea", "Arrivo");
			await page.keyboard.press("Enter");
		},
		mark: 'button[aria-label="Invia"] > [data-wait]',
	},
	"a file being taken into a field": {
		seed: { state: world(), slow: { attach_file: 60_000 } },
		go: async (page) => {
			await openTalk(page, "Visita al cantiere");
			const chooser = await page.waitForSelector("input[type=file]");
			await (chooser as ElementHandle<HTMLInputElement>).uploadFile(import.meta.filename);
		},
		mark: "[data-wait-of] [data-wait]",
	},
	"a message sending its file": {
		seed: {
			state: world({
				connection: "offline",
				messages: { c2: [{ ...mine("m9", "Arrivo", "waiting"), files: [VIDEO], sending: 40 }] },
			}),
		},
		go: (page) => openTalk(page, "Visita al cantiere"),
		mark: "main [data-wait-of] [data-wait]",
	},
	"a picture of a conversation arriving": {
		seed: {
			state: world({ messages: { c2: [{ ...mine("m9", "Guarda"), files: [PHOTO] }] } }),
			silent: ["file_content"],
		},
		go: (page) => openTalk(page, "Visita al cantiere"),
		mark: "main [data-wait-of] [data-wait]",
	},
	"a work being stopped": {
		seed: { state: atWork([], working()) },
		go: async (page) => {
			await openTalk(page, "Catalogo di primavera");
			await press(page, "Ferma il lavoro");
		},
		mark: 'button[aria-label="Ferma il lavoro"] > [data-wait]',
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
		mark: "[data-request] footer button > [data-wait]",
	},
	"an agent being made": {
		seed: { state: world(), slow: { create_agent: 60_000 } },
		go: async (page) => {
			await press(page, "Nuovo agente");
			await page.locator("main form input[type=text]").fill("Ada");
			await press(page, "Crea Ada");
		},
		mark: "main form button[type=submit] > [data-wait]",
	},
	"a computer being looked for by its code": {
		seed: { state: world(), silent: ["look_computer"] },
		go: async (page) => {
			await settings(page, "Dispositivi");
			await press(page, "Collega un computer");
			await page.type("section[aria-labelledby=join] input", "ABCD");
			await page.keyboard.press("Enter");
		},
		mark: "section[aria-labelledby=join] button[type=submit] > [data-wait]",
	},
	"this computer being connected": {
		seed: { state: world(alone) },
		go: computer,
		mark: 'section[aria-label="Questo computer"] [data-wait]',
	},
	"the engine being downloaded, of no known size": {
		seed: { state: world(alone) },
		go: async (page) => {
			await computer(page);
			await page.evaluate(() => window.core.connecting({ is: "downloading", done: 5, whole: null }));
			// No bar: a share of an unknown whole would be made up.
			await page.waitForFunction(() => !document.querySelector("progress"));
		},
		mark: 'section[aria-label="Questo computer"] [data-wait]',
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
		mark: 'button[aria-label="Lavora in una cartella"] > [data-wait]',
	},
	"an account being connected": {
		seed: { state: world({ accounts: [], providers: [], signIns: [signIn({})] }) },
		go: (page) => settings(page),
		mark: "section[data-status] [data-wait]",
	},
	"a fingerprint being kept": {
		seed: { state: world(), silent: ["save_finger"] },
		go: async (page) => {
			await settings(page, "Accesso");
			await has(page, "luca@example.com");
			await press(page, "Usa l'impronta");
		},
		mark: "main button[aria-busy] > [data-wait]",
	},
	"the changes being opened": {
		seed: { state: changes.state, silent: ["review"] },
		go: changes.open,
		mark: `${changes.region} [data-wait]`,
	},
	"a changed file being read": {
		seed: { state: changes.state, silent: ["review_file"] },
		go: changes.file,
		mark: `${changes.region} li [data-wait]`,
	},
	"the commits being brought into the project": {
		seed: { state: changes.state },
		go: async (page) => {
			await changes.open(page);
			await press(page, "Porta nel progetto");
		},
		mark: `${changes.region} button[aria-busy] > [data-wait]`,
	},
	"a pull request being asked for": {
		seed: { state: changes.state, silent: ["retry"] },
		go: async (page) => {
			await changes.open(page);
			await press(page, "Apri una pull request");
		},
		mark: `${changes.region} button[aria-busy] > [data-wait]`,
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
		mark: "main [data-tone=warning] > [data-wait]",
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
			await moves(page, state.mark);
			await page.done();
		},
		30_000,
	);
});

// ---- Failing.

type Failing = State & {
	/** What the person reads once it has failed. */
	says: string;
};

const NO = "storage";
const failing = (state: object, command: string, why = NO): Seeded => ({ state, fails: { [command]: why } });
const asks = atWork([], beside(), {
	conversations: [{ ...talk("c1", "Catalogo"), agent: "a1", stands: "asks" }],
});
const stoppedWork = atWork([], working());
const asked = atWork([permission("m2", "r1", request)], working());

/** What each wait shows once what it waits for has failed: why, and no mark any more. */
const FAILURES: Record<string, Failing> = {
	"who is here, on the first screen": {
		seed: { state: out(SIGNED_OUT), fails: { owner: NO } },
		mark: "main [data-wait]",
		says: "Il tuo primo agente ti aspetta",
	},
	"getting in with a name": {
		seed: failing(out(SIGNED_OUT, NEW), "enter_as_owner", "offline"),
		go: (page) => press(page, "Entra"),
		mark: "main form [data-wait]",
		says: "connessione",
	},
	"the model accounts": {
		seed: failing(models(), "model_accounts", "offline"),
		go: (page) => settings(page),
		mark: "main [data-of]",
		says: "connessione",
	},
	"what is left of a plan": {
		seed: failing(models(), "model_usage", "offline"),
		go: (page) => settings(page),
		mark: "main article [data-wait]",
		says: "",
	},
	"a connection to a provider": {
		seed: failing(models({ signIns: [] }), "start_model_sign_in", "offline"),
		go: connect,
		mark: "[data-setting=connect] [data-wait]",
		says: "connessione",
	},
	"who is here": {
		seed: { state: world(), fails: { watch_access: NO } },
		mark: "[data-wait]",
		says: "Vera non risponde",
	},
	"the list": { seed: failing(world(), "watch_list"), mark: "[data-wait]", says: "La copia non si legge" },
	"a conversation": {
		seed: failing(world(), "watch_conversation"),
		go: (page) => row(page, "Catalogo di primavera"),
		mark: "main [data-wait]",
		says: "non si può leggere",
	},
	"a conversation the device cannot read": {
		seed: { state: world(), unreadable: true },
		go: (page) => row(page, "Catalogo di primavera"),
		mark: "main [data-wait]",
		says: "non si può leggere",
	},
	"the chat with an agent": {
		seed: failing(world({ team }), "chat"),
		go: (page) => page.click(`header [data-agent="a1"]`),
		mark: "main [data-wait]",
		says: "",
	},
	"a request on Today": {
		seed: failing(asks, "watch_work"),
		mark: "main [data-of]",
		says: "La richiesta non si è potuta leggere.",
	},
	devices: {
		seed: failing(world(), "devices", "offline"),
		go: (page) => settings(page, "Dispositivi"),
		mark: "main [data-of]",
		says: "connessione",
	},
	"the account": {
		seed: failing(world(), "account", "offline"),
		go: (page) => settings(page, "Accesso"),
		mark: "main [data-wait]",
		says: "connessione",
	},
	"the permissions": {
		seed: failing(world(), "permissions", "offline"),
		go: (page) => settings(page, "Permessi"),
		mark: "main [data-wait]",
		says: "Queste scelte si leggono",
	},
	"a message": {
		seed: failing(world(), "say"),
		go: async (page) => {
			await openTalk(page, "Visita al cantiere");
			await page.type("textarea", "Arrivo");
			await page.keyboard.press("Enter");
		},
		mark: "main [data-wait]",
		says: "non è stato salvato",
	},
	"a stop": {
		seed: failing(stoppedWork, "stop"),
		go: async (page) => {
			await openTalk(page, "Catalogo di primavera");
			await press(page, "Ferma il lavoro");
		},
		mark: 'button[aria-label="Ferma il lavoro"] > [data-wait]',
		says: "non è stata salvata",
	},
	"a yes": {
		seed: failing(asked, "decide"),
		go: async (page) => {
			await openTalk(page, "Catalogo di primavera");
			await page.waitForSelector("[data-request] footer");
			await sleep(700);
			await press(page, "Esegui", "[data-request] button");
		},
		mark: "[data-request] [data-wait]",
		says: "non è stata salvata",
	},
	"a new agent": {
		seed: failing(world(), "create_agent", "offline"),
		go: async (page) => {
			await press(page, "Nuovo agente");
			await page.locator("main form input[type=text]").fill("Ada");
			await press(page, "Crea Ada");
		},
		mark: "main form [data-wait]",
		says: "connessione",
	},
	"a computer's code": {
		seed: failing(world(), "look_computer", "expired"),
		go: async (page) => {
			await settings(page, "Dispositivi");
			await press(page, "Collega un computer");
			await page.type("section[aria-labelledby=join] input", "ABCD");
			await page.keyboard.press("Enter");
		},
		mark: "section[aria-labelledby=join] [data-wait]",
		says: "Codice non valido",
	},
	"this computer": {
		seed: failing(world(alone), "connect_computer", "Il computer non risponde."),
		go: computer,
		mark: 'section[aria-label="Questo computer"] [data-wait]',
		says: "Riprova",
	},
	"a folder": {
		seed: failing(
			world({ team, here: "connected", local: { id: PORTATILE.id, folders: [] } }),
			"pick_folder",
			"Questa cartella non si affida agli agenti.",
		),
		go: async (page) => {
			await press(page, "Nuovo lavoro", "nav button");
			await page.click("button[aria-label='Lavora in una cartella']");
			await press(page, "Nuova cartella", "[role=menuitem], [role=menuitemradio]");
		},
		mark: 'button[aria-label="Lavora in una cartella"] > [data-wait]',
		says: "non si affida",
	},
	"a fingerprint": {
		seed: failing(world(), "save_finger", "offline"),
		go: async (page) => {
			await settings(page, "Accesso");
			await has(page, "luca@example.com");
			await press(page, "Usa l'impronta");
		},
		mark: "main button [data-wait]",
		says: "connessione",
	},
	"an account being connected": {
		seed: {
			state: world({
				accounts: [],
				providers: [],
				signIns: [signIn({ sign_in: { ...signIn({}).sign_in, status: "failed", error: "no" } })],
			}),
		},
		go: (page) => settings(page),
		mark: "section[data-status] [data-wait]",
		says: "Claude",
	},
	"what was pasted": {
		seed: failing(
			world({
				accounts: [],
				providers: [],
				signIns: [
					signIn({
						sign_in: {
							...signIn({}).sign_in,
							show: { url: "https://example.com/sign-in", instructions: null, code: null, returns_to: null },
							paste: true,
						},
					}),
				],
			}),
			"tell_model_sign_in",
			"offline",
		),
		go: async (page) => {
			await settings(page);
			await page.waitForSelector("section[data-status] form input");
			await page.type("section[data-status] form input", "abc");
			await page.keyboard.press("Enter");
		},
		mark: "section[data-status] form [data-wait]",
		says: "connessione",
	},
	"the rest of a step": {
		seed: failing(atWork([step("m2", "s1", "Controllo le prove", true, true)], beside()), "open_step"),
		go: async (page) => {
			await openTalk(page, "Catalogo di primavera");
			// The line that folds the steps, then the step.
			await page.click("main [data-after] button[aria-expanded]");
			await page.click("main li button[data-state]");
			await press(page, "Mostra tutto");
		},
		mark: "main button [data-wait]",
		says: "serve la connessione",
	},
	"signing out of this device": {
		seed: failing(world(), "sign_out", "offline"),
		go: async (page) => {
			await settings(page, "Dispositivi");
			await page.click('button[aria-label="Esci da questo dispositivo"]');
			await press(page, "Esci", "[data-inline] button");
		},
		mark: "[data-wait]",
		says: "connessione",
	},
	"the changes": {
		seed: failing(changes.state, "review", "offline"),
		go: changes.open,
		mark: `${changes.region} [data-wait]`,
		says: "Le modifiche non si sono potute aprire.",
	},
	"a changed file": {
		seed: { state: { ...changes.state, files: {} } },
		go: changes.file,
		mark: `${changes.region} li [data-wait]`,
		says: "Adesso non si apre",
	},
	"bringing the commits into the project": {
		seed: failing(changes.state, "merge"),
		go: async (page) => {
			await changes.open(page);
			await press(page, "Porta nel progetto");
		},
		mark: `${changes.region} [data-wait]`,
		says: "Non è stato salvato. Riprova.",
	},
	"erasing another account's copy": {
		seed: failing(world({ todo: { pending: [], kept: 1 } }), "erase_kept"),
		go: async (page) => {
			await settings(page, "Dispositivi");
			await press(page, "Cancellala");
			await press(page, "Cancellala", "[data-inline] button");
		},
		mark: "main [data-wait]",
		says: "non si è potuta cancellare",
	},
	"signing out of a copy that does not open": {
		seed: { state: world({ access: { is: "stopped", problem: "wrong_key" } }), fails: { sign_out: NO } },
		go: async (page) => {
			await press(page, "Esci");
			await press(page, "Esci", "dialog button");
		},
		mark: "[data-wait]",
		says: "La copia non si apre",
	},
};

test.each(Object.keys(FAILURES))(
	"ends when it fails: %s",
	async (name) => {
		const failure = FAILURES[name] as Failing;
		const page = await open(failure.seed, failure.ready ? { ready: failure.ready } : {});
		await failure.go?.(page);
		if (failure.says) await has(page, failure.says);
		// Past the least time a wait stays, and well before anything is said to be long.
		await sleep(900);
		expect(await page.$(failure.mark)).toBeNull();
		await page.done();
	},
	30_000,
);

test("a request that could not be read is asked for again by its button", async () => {
	const page = await open(failing(asks, "watch_work"));
	await has(page, "La richiesta non si è potuta leggere.");
	await announced(page, "La richiesta non si è potuta leggere.");
	const before = (await calls(page, "watch_work")).length;
	await page.click('main button[aria-label="Riprova"]');
	await page.waitForFunction(
		(before) => window.core.calls.filter(([n]) => n === "watch_work").length > before,
		{},
		before,
	);
	await page.done();
}, 30_000);

test("once this computer is let in, nothing offers to cancel what goes on", async () => {
	const page = await open({ state: world(alone) });
	await computer(page);
	await page.evaluate(() => window.core.connecting({ is: "installing", name: "Portatile" }));
	await has(page, "Avvio");
	await has(page, "Sta impiegando più del solito.");
	expect(await page.$$eval('section[aria-label="Questo computer"] button', (all) => all.length)).toBe(0);
	await page.done();
}, 30_000);

// ---- Heard.

test("a wait is said to who does not see it, and a busy button keeps its name", async () => {
	const page = await open({ state: world(), silent: ["devices"], slow: { create_agent: 60_000 } });
	await settings(page, "Dispositivi");
	await announced(page, "Carico i dispositivi…");
	await press(page, "Torna a Vera");
	await press(page, "Nuovo agente");
	await page.locator("main form input[type=text]").fill("Ada");
	await press(page, "Crea Ada");
	const button = await page.waitForSelector("main form button[type=submit][data-busy]");
	expect((await page.accessibility.snapshot({ root: button as never }))?.name).toBe("Crea Ada");
	expect(await button?.evaluate((e) => e.getAttribute("aria-busy"))).toBe("true");
	await page.done();
}, 30_000);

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
