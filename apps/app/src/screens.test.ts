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
	did,
	ELIA,
	frames,
	has,
	long,
	mine,
	NOW,
	open,
	openTalk,
	PORTATILE,
	permission,
	press,
	question,
	type Seeded,
	type Shown,
	scroller,
	serveApp,
	settle,
	step,
	talk,
	theirs,
	working,
	world,
} from "../test/harness";

serveApp();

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
					notice: { notice: "account", provider: "anthropic", fault: { is: "ended" }, other: false },
				}),
				did("m2", {
					did: "notice",
					notice: { notice: "account", provider: "openai", fault: { is: "unreachable" }, other: true },
				}),
			]),
		},
		go: (page) => openTalk(page, "Catalogo di primavera"),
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
	"way-in": { seed: { state: { access: { is: "signed_out", note: null } } } },
	"way-ended": { seed: { state: { access: { is: "signed_out", note: "ended" } } } },
	"way-kept": { seed: { state: { access: { is: "signed_out", note: "kept" } } } },
	"way-offline": {
		seed: { state: { access: { is: "signed_out", note: null } }, fails: { sign_in: "offline" } },
		async go(page, lang) {
			await press(page, lang === "it" ? "Accedi" : "Sign in");
			await page.waitForSelector("[data-tone=warning]");
		},
	},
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
	"recovery-asked": {
		seed: {
			state: {
				...world(),
				account_of: {
					id: "luca",
					name: "Luca Ferri",
					email: "luca@example.com",
					passkeys: 1,
					outside: null,
					codes_left: null,
					asked_back: {
						asked_at: 1798000000000,
						ready_at: 1798086400000,
						address: "203.0.113.7",
						browser: "Chrome, Windows",
					},
					held_until: null,
					code_used_at: null,
				},
			},
		},
		async go(page, lang) {
			await has(page, lang === "it" ? "Non sono io" : "Not me");
			await has(page, "passkey");
			await press(page, lang === "it" ? "Non sono io" : "Not me");
			await has(page, "203.0.113.7 (Chrome, Windows)");
		},
	},
	"recovery-held": {
		seed: {
			state: {
				...world(),
				account_of: {
					id: "luca",
					name: "Luca Ferri",
					email: "luca@example.com",
					passkeys: 1,
					outside: null,
					codes_left: 7,
					asked_back: null,
					held_until: 1798600000000,
					code_used_at: 1798000000000,
				},
			},
		},
		async go(page, lang) {
			await has(page, lang === "it" ? "cassaforte" : "vault");
		},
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
			await page.waitForSelector("dialog[open]");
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
			await page.waitForSelector("dialog[open]");
			await press(page, lang === "it" ? "Scollega" : "Sign out", "dialog[open] button");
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
								{ path: "/srv/studio-nord/progetti-di-primavera", work: true, missing: true, not_shared: null },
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

/** What the accessibility checker finds wrong. */
async function violations(page: Page) {
	await settle(page);
	return page.evaluate(async () => {
		const result = await window.axe.run(document);
		return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
	});
}

/** What a finger would miss. */
const tooSmall = (page: Page) =>
	page.evaluate(() =>
		[...document.querySelectorAll<HTMLElement>("button, textarea, fieldset label")]
			.filter((e) => e.offsetParent)
			.map((e) => ({ name: e.getAttribute("aria-label") ?? e.textContent, box: e.getBoundingClientRect() }))
			.filter(({ box }) => box.width < 43.5 || box.height < 43.5)
			.map(({ name, box }) => `${name} ${box.width}x${box.height}`),
	);

/** What does not fit, or stands in two columns. */
const misfits = (page: Page) =>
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

async function show(name: string, shown: Shown) {
	const screen = SCREENS[name] as (typeof SCREENS)[string];
	const page = await open(screen.seed, shown);
	await screen.go?.(page, shown.lang ?? "it");
	await frames(page);
	await settle(page);
	return page;
}

const scheme = async (page: Page, theme: "light" | "dark") => {
	await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: theme }]);
	await frames(page);
};

// A screen is loaded once for each language and width, and looked at in every way: loading is what takes the time.
test.each((["it", "en"] as const).flatMap((lang) => [390, 1280].map((width) => ({ lang, width }))))(
	"every screen is accessible in both themes, can be hit, and fits larger text, in $lang at $width px",
	async ({ lang, width }) => {
		for (const name of Object.keys(SCREENS)) {
			// What a test presses is named in Italian.
			if (lang === "en" && name === "link-asked") continue;
			const page = await show(name, { lang, width });
			await page.evaluate(axe.source);
			expect(await violations(page), `${name}, light`).toEqual([]);
			await scheme(page, "dark");
			expect(await page.$eval("html", (e) => e.dataset.theme), name).toBe("dark");
			expect(await violations(page), `${name}, dark`).toEqual([]);
			if (width < 600) expect(await tooSmall(page), name).toEqual([]);
			await page.addStyleTag({ content: ":root { font-size: 150%; }" });
			await frames(page);
			await settle(page);
			expect(await misfits(page), `${name}, larger text`).toEqual([]);
			await page.done();
		}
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
