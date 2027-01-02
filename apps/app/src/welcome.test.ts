// @vitest-environment node
// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* The way in on one's own machine, with no account, and what is said of the account that is not there. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import axe from "axe-core";
import type { Page } from "puppeteer-core";
import { describe, expect, test } from "vitest";
import { calls, has, open, press, type Seeded, serveApp, text, violations, world } from "../test/harness";

serveApp();

const NEW = { is: "new", suggested: "Luca Ferri" };
const out = (owner: object, more: object = {}): Seeded => ({
	state: world({
		access: { is: "signed_out", note: null, invited: false },
		here: "not_connected",
		owner,
		entrance: NOTHING,
		...more,
	}),
});
const title = (page: Page, name: string) =>
	page.waitForFunction((name) => document.querySelector("h1")?.textContent === name, {}, name);
/** Somebody let in on their own machine: a name, and nothing else. */
const NOBODY = {
	id: "luca",
	name: "Luca Ferri",
	email: "",
	passkeys: 0,
	local: true,
	codes_left: null,
	code_used_at: null,
	held_until: null,
	another: false,
	waiting: [],
};
/* What a server of one's own machine offers when it sends no mail and has no Google. */
const NOTHING = { mail: false, outside: null, finger: null, numbers_sent_to: null };
const without = "Niente account. Resta tutto su questo Mac";
const NO_ACCOUNT = "Prova senza account";

describe("on one's own machine", () => {
	test("the first time it asks the name, filled in, and one press gets in and connects the computer", async () => {
		const page = await open(out(NEW));
		await title(page, "Come ti chiami?");
		expect(await page.$eval("input", (input) => input.value)).toBe("Luca Ferri");
		await has(page, without);
		// No browser, no passkey, nothing of an account to make.
		expect(await text(page)).not.toMatch(/Accedi|passkey|browser/);
		await press(page, "Entra");
		await page.waitForSelector("nav");
		// The one who greeted hops as its screen leaves, though the press went from signed out straight to in.
		const leaving = "main[aria-hidden] [data-lively]";
		expect(await page.$eval(leaving, (face) => face.getAttribute("data-mood"))).toBe("glad");
		await page.waitForFunction((selector) => !document.querySelector(selector), {}, leaving);
		expect(await calls(page, "enter_as_owner")).toEqual([{ name: "Luca Ferri", language: "it" }]);
		await page.waitForFunction(() => window.core.calls.some(([name]) => name === "connect_computer"));
		expect(await calls(page, "connect_computer")).toHaveLength(1);
		expect(await calls(page, "sign_in")).toEqual([]);
		// It asks for nothing while it connects.
		await page.evaluate(() => window.core.connecting({ is: "downloading", done: 1, whole: 2 }));
		await has(page, "Scarico il motore degli agenti");
		expect(await text(page)).not.toContain("1 richiesta");
		await page.done();
	}, 30_000);

	test("takes the name as typed, and not an empty one", async () => {
		const page = await open(out(NEW));
		await title(page, "Come ti chiami?");
		await page.click("input", { count: 3 });
		await page.keyboard.press("Backspace");
		expect(await page.$eval("button[type=submit]", (button) => button.disabled)).toBe(true);
		await page.keyboard.press("Enter");
		await page.type("input", "  Sara Riva ");
		await page.keyboard.press("Enter");
		await page.waitForSelector("nav");
		expect(await calls(page, "enter_as_owner")).toEqual([{ name: "Sara Riva", language: "it" }]);
		await page.done();
	}, 30_000);

	test("afterwards the way in is one button with their name, also after the access ended", async () => {
		const page = await open(out({ is: "known", name: "Luca Ferri" }));
		await title(page, "Rieccoti");
		expect(await page.$("input")).toBeNull();
		await page.evaluate(() => window.core.access({ is: "signed_out", note: "ended" }));
		await has(page, "la ritrovi entrando");
		await press(page, "Entra come Luca Ferri");
		await page.waitForSelector("nav");
		expect(await calls(page, "enter_as_owner")).toEqual([{ name: null, language: "it" }]);
		await page.done();
	}, 30_000);

	test("where its server offers an account, that comes first, with a way to go without", async () => {
		const offered = { mail: true, outside: "Google", finger: null, numbers_sent_to: null };
		const page = await open(out(NEW, { entrance: offered }));
		await title(page, "Crea il tuo account");
		// An account on the person's own machine: there is no one else's privacy to read.
		expect(await page.$$eval("button", (all) => all.map((button) => button.textContent))).not.toContain("Privacy");
		await press(page, NO_ACCOUNT);
		await title(page, "Come ti chiami?");
		await has(page, without);
		await press(page, "Torna all'account");
		await title(page, "Crea il tuo account");
		expect(await calls(page, "enter_as_owner")).toEqual([]);
		await page.done();
	}, 30_000);

	test("says that it is starting until its server answers", async () => {
		const page = await open(out({ is: "starting" }));
		await title(page, "Vera si sta avviando…");
		expect(await page.$("button")).toBeNull();
		await page.evaluate(() => {
			Object.assign(window.core.state, { owner: { is: "new", suggested: "Giulia Conti" } });
		});
		await title(page, "Come ti chiami?");
		expect(await page.$eval("input", (input) => input.value)).toBe("Giulia Conti");
		await page.done();
	}, 30_000);

	test("after a while says that it does not open and the one thing to do, and still gets there if it does", async () => {
		// The half minute of waiting, made short.
		const before = async (page: Page) => {
			await page.evaluateOnNewDocument(() => {
				const real = window.setTimeout;
				window.setTimeout = ((run: () => void, ms?: number) =>
					real(run, ms === 30_000 || ms === 130_000 ? 50 : ms)) as never;
			});
		};
		const page = await open(out({ is: "starting" }), { before });
		await title(page, "Vera non si apre");
		// Vera is started again first, and only past that the Mac.
		expect(await text(page)).not.toContain("Riavvia il Mac");
		await press(page, "Riavvia Vera");
		await has(page, "Riavvia il Mac per farla ripartire.");
		expect(await calls(page, "restart_vera")).toHaveLength(1);
		await page.evaluate(() => {
			Object.assign(window.core.state, { owner: { is: "known", name: "Luca Ferri" } });
		});
		await title(page, "Rieccoti");
		expect(await text(page)).not.toContain("Riavvia il Mac");
		await page.done();
	}, 30_000);

	test("where Vera cannot be started again the Mac is all that is left", async () => {
		const before = async (page: Page) => {
			await page.evaluateOnNewDocument(() => {
				const real = window.setTimeout;
				window.setTimeout = ((run: () => void, ms?: number) =>
					real(run, ms === 30_000 || ms === 130_000 ? 50 : ms)) as never;
			});
		};
		const page = await open({ ...out({ is: "starting" }), fails: { restart_vera: "failed" } }, { before });
		await press(page, "Riavvia Vera");
		await has(page, "Riavvia il Mac per farla ripartire.");
		expect(await page.$("main button")).toBeNull();
		await page.done();
	}, 30_000);

	test("says why it did not get in, and connects nothing", async () => {
		const page = await open({ ...out(NEW), fails: { enter_as_owner: "offline" } });
		await title(page, "Come ti chiami?");
		await press(page, "Entra");
		await has(page, "Il server non risponde");
		expect(await page.$eval("button[type=submit]", (button) => button.disabled)).toBe(false);
		await page.evaluate(() => window.core.access({ is: "signed_in" }));
		await page.waitForSelector("nav");
		expect(await calls(page, "connect_computer")).toEqual([]);
		await page.done();
	}, 30_000);

	test("stands accessibility in both themes", async () => {
		for (const theme of ["light", "dark"] as const) {
			for (const owner of [NEW, { is: "known", name: "Luca Ferri" }]) {
				const page = await open(out(owner), { theme, width: 390 });
				await page.waitForSelector("button[type=submit]");
				await page.evaluate(axe.source);
				expect(await violations(page)).toEqual([]);
				await page.done();
			}
		}
	}, 60_000);
});

describe("without an account", () => {
	const inside: Seeded = { state: world({ account_of: NOBODY }) };

	test("the chat asks for nothing, and settings say what is missing with no button that leads nowhere", async () => {
		const page = await open(inside);
		await page.waitForSelector("nav li");
		await page.waitForFunction(() => window.core.calls.some(([name]) => name === "account"));
		expect(await text(page)).not.toMatch(/codici|passkey|niente account|crea account/i);
		// A mark, and nothing that asks.
		await has(page, "Solo su questo Mac");
		await press(page, "Il tuo menu");
		await page.click("[role=menu] button:last-child");
		await press(page, "Accesso", "[data-settings-pages] button");
		await has(page, without);
		const shown = await text(page);
		expect(shown).toContain("Luca Ferri");
		expect(shown).not.toMatch(/Passkey|Gestisci|Crea account|Più tardi/);
		await press(page, "Dispositivi", "[data-settings-pages] button");
		await has(page, "Per ritrovare i tuoi agenti sul telefono");
		expect(await text(page)).not.toMatch(/Crea account|Più tardi/);
		await page.done();
	}, 30_000);
});

// ---- Pictures, to be looked at. `VERA_PICTURES=<folder>` writes them.

test.runIf(process.env.VERA_PICTURES)(
	"takes a picture of the way in on one's own machine",
	async () => {
		const folder = process.env.VERA_PICTURES as string;
		mkdirSync(folder, { recursive: true });
		const screens = {
			"own-starting": out({ is: "starting" }),
			"own-name": out(NEW),
			"own-back": out({ is: "known", name: "Luca Ferri" }),
			"own-today": { state: world({ account_of: NOBODY }) },
			"own-settings": { state: world({ account_of: NOBODY }) },
		};
		for (const lang of ["it", "en"] as const)
			for (const theme of ["light", "dark"] as const)
				for (const width of [390, 1280])
					for (const [name, seed] of Object.entries(screens)) {
						// With less motion the screen is there at once: a picture is of it at rest.
						const before = (page: Page) =>
							page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
						const page = await open(seed, { lang, theme, width, before });
						// As narrow as a phone the line has no room for the mark.
						if (name === "own-today") {
							await page.waitForSelector("nav li");
							if (width > 390) await has(page, lang === "it" ? "Solo su questo Mac" : "Only on this Mac");
						}
						if (name === "own-settings") {
							await page.waitForSelector("nav li");
							await press(page, lang === "it" ? "Il tuo menu" : "Your menu");
							await page.click("[role=menu] button:last-child");
							await press(page, lang === "it" ? "Accesso" : "Signing in", "[data-settings-pages] button");
							await has(page, "Luca Ferri");
						}
						await page.screenshot({ path: join(folder, `${name}-${lang}-${width}-${theme}.png`) as `${string}.png` });
						await page.done();
					}
	},
	600_000,
);
