// @vitest-environment node
// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* Every screen, in both languages and themes, on a phone and a desktop. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import axe from "axe-core";
import type { Page } from "puppeteer-core";
import { expect, test } from "vitest";
import {
	ADA,
	atWork,
	beside,
	covered,
	did,
	ELIA,
	frames,
	has,
	long,
	mine,
	misfits,
	NOW,
	open,
	openTalk,
	PORTATILE,
	permission,
	press,
	question,
	type Seeded,
	type Shown,
	scheme,
	scroller,
	serveApp,
	settle,
	step,
	talk,
	theirs,
	tooSmall,
	violations,
	working,
	world,
} from "../test/harness";

serveApp();

// ---- Accessibility, both languages and themes, both widths, larger text.

/** Every screen the app has, each reached the way a person reaches it. */
const OUT = { is: "signed_out", note: null, invited: false };
const DOOR = { mail: true, outside: "Google", finger: null, numbers_sent_to: null };
const ME = {
	id: "luca",
	name: "Luca Ferri",
	email: "luca@example.com",
	passkeys: 1,
	local: false,
	codes_left: 7,
	code_used_at: null,
	held_until: null,
	another: false,
	waiting: [],
};
/** A conversation at work on a computer that shares one folder: what gives a card the whole path. */
const SHARING = working({
	now: {
		computer: {
			...PORTATILE,
			machine: {
				version: "1.0.0",
				system: "macOS",
				power: null,
				sleeps_after: null,
				free: null,
				update_failed: null,
				engine_missing: null,
				folders: [
					{
						path: "/Users/luca/Progetti/studio-nord-sito",
						work: true,
						usual: false,
						repository: true,
						missing: false,
						not_shared: null,
					},
				],
			},
		},
		without: null,
		working: true,
		doing: null,
		helpers: [],
	},
});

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
			await page.waitForSelector('button[aria-label="Vai alla fine"], button[aria-label="Go to the end"]');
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
	"today-asking": {
		seed: { state: atWork([], beside(), { work: { c2: [permission("m4", "r9")] }, standing: { c2: beside() } }) },
	},
	"agent-working": {
		seed: {
			state: atWork(
				[
					step("m2", "s1", "Legge le pagine", true),
					step("m2", "s2", "Esegue le prove", false),
					did("m2", {
						did: "helper",
						helper: "h1",
						kind: "task",
						about: "Cerca le foto del cantiere",
						state: "working",
					}),
				],
				working({ behind: [{ id: "h1", kind: "task", label: "Cerca le foto", since: NOW, wakes: true }] }),
			),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
	},
	// A job that goes on by itself: the drawing by the field, the bolt in the list, and what it still asks.
	"job-yolo": {
		seed: {
			state: atWork(
				[
					did("m2", { did: "mode", mode: "yolo", by: "me" }),
					permission("m2", "r1", { why: { by: "leaves", kind: "publication" } }),
				],
				working(),
				{
					conversations: [
						{ ...talk("c1", "Catalogo di primavera"), agent: "a1", stands: "working", mode: "yolo", yours: true },
						{ ...talk("c2", "Visita al cantiere", NOW - 90_000_000), agent: "a2", stands: "done", mode: "auto" },
					],
				},
			),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
	},
	// A program was sent away from Today: the computer it let in is asked about there.
	"today-computer-asks": {
		seed: {
			state: world({
				todo: {
					pending: [{ todo: { what: "decide", computer: "k1", name: "Server di casa" }, failed: null, running: false }],
					kept: 0,
				},
			}),
		},
		go: (page) => has(page, "Server di casa").then(() => {}),
	},
	"way-invite-left": {
		seed: {
			state: {
				access: { ...OUT, invited: true },
				entrance: DOOR,
				invitation: { email: "giulia@example.com", team: "Studio Nord", by: "Luca Ferri" },
			},
		},
		async go(page, lang) {
			await press(page, lang === "it" ? "Lascia l'invito" : "Leave the invitation");
			await has(page, lang === "it" ? "Hai lasciato l'invito" : "You left the invitation");
		},
	},
	"agent-asks-permission": {
		seed: {
			state: atWork([step("m2", "s1", "Legge le pagine", true), permission("m2", "r1", { cut: "00", step: "s1" })]),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
	},
	"agent-asks-long": {
		seed: {
			state: atWork([
				permission("m2", "r1", { input: `{"command":"echo ${"una riga lunga della chiamata; ".repeat(60)}"}` }),
			]),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
	},
	"agent-of-a-colleague": {
		seed: {
			state: atWork([permission("m2", "r1"), question("m2", "r2")], undefined, {
				conversations: [{ ...talk("c1", "Catalogo di primavera"), agent: "a1", yours: false }],
			}),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
	},
	"agent-asks-edit": {
		seed: {
			state: atWork([
				permission("m2", "r1", {
					call: "edit",
					input: JSON.stringify({
						input:
							"@@:open catalogo/README.md\n@@:find\n# Catalogo\nUscita: 2 marzo\n@@:rep\n# Catalogo di primavera\nUscita: 19 marzo\n",
					}),
				}),
			]),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
	},
	"agent-asks-dangerous-start": {
		seed: {
			state: atWork([
				permission("m2", "r1", {
					input: JSON.stringify({
						command: `rm -rf ~/catalogo/originali && ${"cp bozze/pagina.pdf consegne/ && ".repeat(50)}echo fatto`,
					}),
				}),
			]),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
	},
	"agent-no-computer-none-yet": {
		seed: {
			state: atWork(
				[],
				beside({ now: { computer: null, without: "none_yet", working: false, doing: null, helpers: [] } }),
				{ team: { agents: [ELIA, ADA], computers: [] } },
			),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
	},
	"agent-no-computer-removed": {
		seed: {
			state: atWork(
				[],
				beside({ now: { computer: null, without: "removed", working: false, doing: null, helpers: [] } }),
			),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
	},
	"agent-no-computer-limited": {
		seed: {
			state: atWork(
				[],
				beside({ now: { computer: null, without: "limited", working: false, doing: null, helpers: [] } }),
			),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
	},
	"agent-asks-question": {
		seed: { state: atWork([question("m2", "r2")]) },
		go: (page) => openTalk(page, "Catalogo di primavera"),
	},
	"agent-words-waiting": {
		seed: {
			state: atWork(
				[did("m2", { did: "stop", by: "luca" })],
				beside({
					pending: [
						{ message: "m5", later: true, held: false },
						{ message: "m6", later: false, held: true },
					],
					never_read: ["m7"],
					aside: ["m8"],
				}),
				{
					messages: {
						c1: [
							mine("m1", "Prepara il catalogo"),
							theirs("m2", "Guardo i file."),
							mine("m5", "Poi il listino"),
							mine("m6", "Usa le foto nuove"),
							mine("m7", "E il logo"),
							mine("m8", "Grazie a tutti"),
						],
					},
				},
			),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
	},
	"agent-no-account": {
		seed: {
			state: atWork([
				did("m2", { did: "notice", notice: { notice: "no_account" } }),
				did("m2", { did: "notice", notice: { notice: "ask_plan", space: "s1" } }),
				did("m2", {
					did: "notice",
					notice: {
						notice: "account",
						provider: "anthropic",
						name: "Claude",
						account: null,
						by_use: false,
						fault: { is: "ended" },
						paid_off: false,
					},
				}),
				did("m2", {
					did: "notice",
					notice: {
						notice: "account",
						provider: "openai",
						name: "OpenAI",
						account: null,
						by_use: true,
						fault: { is: "unreachable" },
						paid_off: false,
					},
				}),
			]),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
	},
	"agent-job-failed": {
		seed: {
			state: atWork(
				[
					step("m2", "s1", "Legge le pagine", true),
					step("m2", "s2", "Esegue le prove", false),
					did("m2", {
						did: "turn",
						ending: "failed",
						error: "Il server di stampa non risponde",
						model: null,
						usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, cost_micros: 0 },
						paid: null,
					}),
				],
				beside(),
				{ conversations: [{ ...talk("c1", "Catalogo di primavera"), agent: "a1", stands: "failed" }] },
			),
		},
		go: async (page, lang) => {
			await openTalk(page, "Catalogo di primavera");
			await has(page, lang === "it" ? "Riprova" : "Try again");
		},
	},
	search: {
		seed: { state: atWork([]) },
		go: async (page, lang) => {
			await press(page, lang === "it" ? "Cerca" : "Search", "header button");
			await page.waitForSelector("dialog[open] input");
			await page.type("dialog[open] input", "ca");
			await has(page, "Catalogo di primavera");
		},
	},
	"agent-trouble": {
		seed: {
			state: atWork(
				[
					did("m2", { did: "notice", notice: { notice: "gave_up", tries: 3 } }),
					did("m2", {
						did: "runs_later",
						files: [{ path: ".git/hooks/pre-commit", at: 0, aside: ".git/hooks/pre-commit.vera" }],
					}),
				],
				beside({
					now: {
						computer: { ...PORTATILE, on: false, missing: { missing: "bubblewrap" } },
						without: null,
						working: false,
						doing: null,
						helpers: [],
					},
				}),
			),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
	},
	"agents-to-choose": { seed: { state: atWork([]) } },
	"way-in": { seed: { state: { access: OUT } } },
	"way-ended": { seed: { state: { access: { ...OUT, note: "ended" } } } },
	"way-kept": { seed: { state: { access: { ...OUT, note: "kept" } } } },
	"way-offline": {
		seed: { state: { access: OUT }, fails: { sign_in_outside: "offline" } },
		async go(page, lang) {
			await press(page, lang === "it" ? "Continua con Google" : "Continue with Google");
			await page.waitForSelector("[data-tone=warning]");
		},
	},
	"way-numbers": {
		seed: { state: { access: OUT, entrance: { ...DOOR, numbers_sent_to: "luca@example.com" } } },
		async go(page) {
			await page.type("input[autocomplete=one-time-code]", "111111");
			await has(page, "luca@example.com");
		},
	},
	"way-name": {
		seed: { state: { access: OUT, newcomer: true, entrance: { ...DOOR, numbers_sent_to: "paolo@example.com" } } },
		async go(page) {
			await page.type("input[autocomplete=one-time-code]", "123456");
			await page.waitForSelector("input[autocomplete=name]");
		},
	},
	"way-invited": {
		seed: {
			state: {
				access: { ...OUT, invited: true },
				invitation: { email: "giulia@example.com", team: "Studio Nord", by: "Luca Ferri" },
			},
		},
		go: (page) => has(page, "Studio Nord").then(() => {}),
	},
	"way-finger": { seed: { state: { access: OUT, entrance: { ...DOOR, finger: "Luca Ferri" } } } },
	"way-waiting": { seed: { state: { access: { is: "waiting", note: null } } } },
	"way-back-refused": { seed: { state: { access: { is: "waiting", note: "expired" } } } },
	"way-entering": { seed: { state: { access: { is: "entering" } } } },
	settings: { seed: { state: world() }, go: settings },
	"settings-devices": {
		seed: { state: world() },
		async go(page, lang) {
			await settings(page, lang);
			await press(page, lang === "it" ? "Dispositivi" : "Devices", "[data-settings-pages] button");
			await has(page, "iPhone");
		},
	},
	"settings-ways": {
		seed: { state: world() },
		async go(page, lang) {
			await settings(page, lang);
			await press(page, lang === "it" ? "Accesso" : "Signing in", "[data-settings-pages] button");
			await has(page, "luca@example.com");
		},
	},
	"folder-proposed": {
		seed: {
			state: atWork(
				[
					did("m2", {
						did: "request",
						request: "f1",
						ask: {
							kind: "folder",
							name: "studio-nord-sito",
							path: "Progetti/studio-nord-sito",
							copy: true,
						},
						closed: null,
					}),
					did("m2", {
						did: "request",
						request: "f2",
						ask: { kind: "folder", name: "Foto cantiere", path: null, copy: false },
						closed: null,
					}),
				],
				SHARING,
			),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
	},
	// On the computer itself, a folder not shared yet is chosen from the card.
	"folder-chooser": {
		seed: {
			state: atWork(
				[
					did("m2", {
						did: "request",
						request: "f2",
						ask: { kind: "folder", name: "Foto cantiere", path: null, copy: false },
						closed: null,
					}),
				],
				SHARING,
				{ local: { id: PORTATILE.id, folders: [] } },
			),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
	},
	"rule-offer": {
		seed: {
			state: atWork([
				permission("m2", "r1"),
				did("m2", {
					did: "offer",
					request: "r1",
					act: { act: "command", line: "pnpm test --filter catalogo -- --reporter=verbose" },
					folder: "studio-nord-sito",
					until: NOW + 30 * 86_400_000,
					given: null,
				}),
				did("m2", {
					did: "offer",
					request: "r0",
					act: { act: "change", file: "pagine/catalogo.html" },
					folder: "studio-nord-sito",
					until: NOW + 30 * 86_400_000,
					given: true,
				}),
			]),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
	},
	"settings-permissions": {
		seed: {
			state: world({
				permissions: { mode: "yolo" },
				rules: [
					{
						id: "k1",
						act: { act: "command", line: "pnpm test --filter catalogo -- --reporter=verbose" },
						folder: "/Users/luca/Progetti/studio-nord-sito",
						computer: "Portatile",
						agent: "Elia",
						until: NOW + 30 * 86_400_000,
						used: 12,
					},
					{
						id: "k2",
						act: { act: "change", file: "pagine/catalogo.html" },
						folder: "/Users/luca/Progetti/studio-nord-sito",
						computer: "Portatile",
						agent: "Ada",
						until: NOW + 12 * 86_400_000,
						used: 0,
					},
				],
			}),
		},
		async go(page, lang) {
			await settings(page, lang);
			await press(page, lang === "it" ? "Permessi" : "Permissions", "[data-settings-pages] button");
			await has(page, "Yolo");
		},
	},
	"new-device-asks": {
		seed: {
			state: {
				...world(),
				account_of: {
					...ME,
					waiting: [
						{
							id: "d2",
							name: "iPhone",
							kind: "phone",
							used_at: 1798000000000,
							made_at: 1798000000000,
							current: false,
							held_until: 1798600000000,
							system: "iphone",
							same_network: true,
						},
					],
				},
			},
		},
		async go(page, lang) {
			await press(page, lang === "it" ? "Vedi" : "See it");
			await page.waitForSelector("dialog[open]");
		},
	},
	"device-held": {
		seed: {
			state: {
				...world(),
				account_of: { ...ME, held_until: 1798600000000, another: true, code_used_at: 1798000000000 },
			},
		},
		go: (page, lang) => has(page, lang === "it" ? "chiusi fino al" : "closed until").then(() => {}),
	},
	"finger-offered": {
		seed: { state: world({ conversations: [{ ...world().conversations[0], stands: "done" }] }) },
		go: (page, lang) => has(page, lang === "it" ? "la prossima volta" : "next time").then(() => {}),
	},
	"sign-out-asked": {
		seed: {
			state: world({
				drafts: { c2: "Domanda" },
				connection: "offline",
				messages: { c2: [mine("m5", "Confermo", "waiting")] },
			}),
		},
		async go(page, lang) {
			await device(page, lang);
			await press(page, lang === "it" ? "Esci da questo dispositivo" : "Sign out of this device");
			await page.waitForSelector("[data-inline]");
		},
	},
	"computer-asks": {
		seed: {
			state: world({
				codes: {
					"ABCD-EFGH": {
						request: "r1",
						name: "Server di casa",
						system: "Debian GNU/Linux 13",
						missing: { missing: "bubblewrap" },
						address: "192.0.2.14",
						asked_at: NOW,
					},
				},
			}),
		},
		async go(page, lang) {
			await device(page, lang);
			await press(page, lang === "it" ? "Collega un computer" : "Connect a computer");
			await page.type('input[autocapitalize="characters"]', "ABCD-EFGH");
			await page.keyboard.press("Enter");
			await has(page, "192.0.2.14");
		},
	},
	"computer-too": {
		seed: { state: world({ letIn: { d2: [{ id: "k1", name: "Server di casa" }] } }) },
		async go(page, lang) {
			await device(page, lang);
			await press(page, lang === "it" ? "Scollega iPhone" : "Sign out iPhone");
			await page.waitForSelector("[data-inline]");
			await press(page, lang === "it" ? "Scollega" : "Sign out", "[data-inline] button");
			await has(page, "Server di casa");
		},
	},
	"computers-and-undone": {
		seed: {
			state: world({
				computers: [
					{
						id: "k1",
						name: "Server di casa",
						on: false,
						since: NOW - 3_600_000,
						missing: { missing: "bubblewrap" },
						machine: {
							engine_missing: null,
							update_failed: "0.2.0",
							folders: [
								{
									path: "/srv/studio-nord/progetti-di-primavera",
									work: true,
									usual: true,
									missing: true,
									not_shared: null,
								},
								{
									path: "/srv/studio-nord/listini",
									work: false,
									usual: false,
									missing: false,
									not_shared: null,
								},
							],
						},
					},
				],
				todo: {
					pending: [{ todo: { what: "sign_out", device: "d2", name: "iPhone" }, failed: "offline", running: false }],
					kept: 1,
				},
			}),
		},
		go: device,
	},
	"stuck-copy": { seed: { state: { access: { is: "stopped", problem: "wrong_key" } } } },
};

test("a folder shared with the agents is taken back from the devices page", async () => {
	const page = await show("computers-and-undone", { lang: "it" });
	await press(page, "Smetti di condividere /srv/studio-nord/listini");
	await page.waitForSelector("[data-inline]");
	await press(page, "Smetti di condividere", "[data-inline] button");
	await page.waitForFunction(() => !document.body.textContent?.includes("listini"));
	await page.close();
});

async function settings(page: Page, lang: "it" | "en") {
	await press(page, lang === "it" ? "Il tuo menu" : "Your menu");
	await page.click("[role=menu] button:last-child");
	await page.waitForSelector("[data-settings-pages]");
}
/** The devices page, which a wide screen shows at once and a narrow one after its name is pressed. */
async function device(page: Page, lang: "it" | "en") {
	await settings(page, lang);
	await press(page, lang === "it" ? "Dispositivi" : "Devices", "[data-settings-pages] button");
	await has(page, "iPhone");
}

async function show(name: string, shown: Shown) {
	const screen = SCREENS[name] as (typeof SCREENS)[string];
	const page = await open(screen.seed, shown);
	await screen.go?.(page, shown.lang ?? "it");
	await frames(page);
	await settle(page);
	return page;
}

// A screen is loaded once for each language and width, and looked at in every way: loading is what takes the time.
// In two halves: on a slowed processor all of them in one take longer than a test is given.
test.each(
	(["it", "en"] as const).flatMap((lang) =>
		[390, 1280].flatMap((width) => [1, 2].map((half) => ({ lang, width, half }))),
	),
)(
	"every screen is accessible in both themes, can be hit, fits larger text and covers nothing, in $lang at $width px, half $half",
	async ({ lang, width, half }) => {
		// Words, faces and controls drawn over each other, gathered so that one run names them all.
		const over: string[] = [];
		for (const name of Object.keys(SCREENS).filter((_, at) => at % 2 === half - 1)) {
			// What a test presses is named in Italian.
			if (lang === "en" && name === "link-asked") continue;
			const page = await show(name, { lang, width });
			await page.evaluate(axe.source);
			expect(await violations(page), `${name}, light`).toEqual([]);
			await scheme(page, "dark");
			expect(await page.$eval("html", (e) => e.dataset.theme), name).toBe("dark");
			expect(await violations(page), `${name}, dark`).toEqual([]);
			if (width < 600) expect(await tooSmall(page), name).toEqual([]);
			const look = async (as: string) => over.push(...(await covered(page)).map((pair) => `${name}${as}: ${pair}`));
			await look("");
			const larger = await page.addStyleTag({ content: ":root { font-size: 150%; }" });
			await frames(page);
			await settle(page);
			expect(await misfits(page), `${name}, larger text`).toEqual([]);
			await look(", larger text");
			// The wide page made narrower and wider, which spares loading every screen again.
			if (width > 600) {
				for (const other of [768, 1440]) {
					await page.setViewport({ width: other, height: 900 });
					await frames(page);
					await settle(page);
					await look(`, ${other} px, larger text`);
				}
				await larger.evaluate((style) => (style as HTMLStyleElement).remove());
				for (const other of [1440, 768]) {
					await page.setViewport({ width: other, height: 900 });
					await frames(page);
					await settle(page);
					await look(`, ${other} px`);
				}
			}
			await page.done();
		}
		expect(over).toEqual([]);
	},
	180_000,
);

// ---- Pictures, to be looked at. `VERA_PICTURES=<folder>` writes them.

test.runIf(process.env.VERA_PICTURES)(
	"takes a picture of every screen",
	async () => {
		const folder = process.env.VERA_PICTURES as string;
		mkdirSync(folder, { recursive: true });
		const variants = (["it", "en"] as const).flatMap((lang) =>
			(["light", "dark"] as const).flatMap((theme) => [390, 1280].map((width) => ({ lang, theme, width }))),
		);
		for (const shown of variants)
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
