// @vitest-environment node
// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* What is still missing before a first answer: this computer, a model account and a first agent. And a new agent,
   from the top on a desktop and from the list of agents on a phone. */
import axe from "axe-core";
import { describe, expect, test } from "vitest";
import { ADA, calls, ELIA, has, open, PORTATILE, press, serveApp, text, violations, world } from "../test/harness";

serveApp();

const asking = {
	request: "r1",
	name: "Portatile",
	system: "macOS 15.2 (arm64)",
	missing: null,
	address: "127.0.0.1",
	asked_at: Date.UTC(2027, 0, 2, 9, 30),
};
const bare = { team: { agents: [], computers: [] }, accounts: [] };

describe("before a first answer", () => {
	test("this computer is let in only by the yes on its card", async () => {
		const page = await open({ state: world({ ...bare, here: "not_connected" }) });
		await has(page, "Questo computer");
		// A request on Today, counted as one.
		await has(page, "Una richiesta per te");
		await press(page, "Collega");
		await has(page, "Preparo il computer");
		expect(await calls(page, "connect_computer")).toMatchObject([{ language: "it" }]);
		await page.evaluate(() => window.core.connecting({ is: "downloading", done: 5, whole: 10 }));
		await page.waitForSelector("progress[value='5']");
		await page.evaluate((asking) => window.core.connecting({ is: "asking", asking }), asking);
		await has(page, "chiede di collegarsi");
		expect(await calls(page, "approve_computer")).toEqual([]);
		await page.evaluate(axe.source);
		expect(await violations(page)).toEqual([]);
		await press(page, "Collega");
		expect(await calls(page, "approve_computer")).toEqual([{ request: "r1" }]);
		await page.evaluate(() => window.core.connecting({ is: "installing", name: "Portatile" }));
		await has(page, "Avvio…");
		await page.evaluate((computer) => {
			window.core.team({ agents: [], computers: [computer] });
			window.core.connecting({ is: "done", name: "Portatile" });
		}, PORTATILE);
		// With the computer there, its card is gone.
		await page.waitForFunction(() => !document.body.innerText.includes("Questo computer"));
		await has(page, "Nessuna richiesta");
		await page.done();
	}, 30_000);

	test("a no lets nothing in and gives up", async () => {
		const page = await open({ state: world({ ...bare, here: "not_connected" }) });
		await has(page, "Questo computer");
		await press(page, "Collega");
		await has(page, "Preparo il computer");
		await page.evaluate((asking) => window.core.connecting({ is: "asking", asking }), asking);
		await has(page, "chiede di collegarsi");
		const stopped = (await calls(page, "unwatch")).length;
		await press(page, "No");
		await page.waitForFunction(() => !document.body.innerText.includes("chiede di collegarsi"));
		expect(await calls(page, "refuse_computer")).toEqual([{ request: "r1" }]);
		expect(await calls(page, "approve_computer")).toEqual([]);
		expect(await calls(page, "unwatch")).toHaveLength(stopped + 1);
	}, 30_000);

	test("why it did not finish is said, with a way to try again", async () => {
		const page = await open({ state: world({ ...bare, here: "not_connected" }) });
		await has(page, "Questo computer");
		await press(page, "Collega");
		await has(page, "Preparo il computer");
		await page.evaluate(() => window.core.connecting({ is: "failed", why: "Il disco è pieno." }));
		await has(page, "Il disco è pieno.");
		await press(page, "Riprova");
		expect(await calls(page, "connect_computer")).toHaveLength(2);
	}, 30_000);

	test("with no account, Today leads to the page of models and accounts", async () => {
		const page = await open({ state: world({ team: { agents: [ELIA], computers: [PORTATILE] }, accounts: [] }) });
		await has(page, "Modelli e account");
		await press(page, "Apri Modelli e account");
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Impostazioni");
		await page.done();
	}, 30_000);

	test("a first agent is made with its name and look, and its chat opens", async () => {
		const page = await open({ state: world(bare) });
		await has(page, "Il tuo primo agente");
		await press(page, "Nuovo agente", "header button");
		await page.waitForSelector("input[maxlength='12']");
		await page.evaluate(axe.source);
		expect(await violations(page)).toEqual([]);
		await press(page, "Crea");
		// Without a name there is nobody to make.
		expect(await calls(page, "create_agent")).toEqual([]);
		await page.type("input[maxlength='12']", "Nina");
		await page.click("input[aria-label='Gufetto']");
		await page.click("input[aria-label='Verde']");
		await press(page, "Crea Nina");
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Nina");
		expect(await calls(page, "create_agent")).toEqual([{ name: "Nina", look: { colour: "green", character: "owl" } }]);
		expect(await calls(page, "chat")).toHaveLength(1);
		// Back goes to Today, not to the form.
		await page.goBack();
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Vera");
		expect(await text(page)).not.toContain("Il tuo primo agente");
		await page.done();
	}, 30_000);

	test("on a phone a new agent is asked from the list of agents", async () => {
		const page = await open(
			{ state: world({ team: { agents: [ELIA, ADA], computers: [PORTATILE] } }) },
			{ width: 390 },
		);
		await page.click("header button[aria-haspopup='dialog']");
		await press(page, "Nuovo agente", "dialog button");
		await page.waitForSelector("input[maxlength='12']");
		await page.goBack();
		await page.waitForFunction(() => !document.querySelector("input[maxlength='12']"));
		await page.done();
	}, 30_000);

	test("nothing is said of folders until one is chosen, and a new one is shared only by a yes", async () => {
		const shared = (path: string, repository: boolean, usual = false) => ({
			path,
			work: true,
			usual,
			repository,
			missing: false,
			not_shared: null,
		});
		const folders = [shared("/home/luca/Vera", false, true), shared("/home/luca/sito", true)];
		const page = await open({
			state: world({
				team: { agents: [ELIA], computers: [{ ...PORTATILE, machine: { folders } }] },
				accounts: [{ id: "m1", provider: "anthropic" }],
				here: "connected",
				local: { id: PORTATILE.id, folders },
				pick: {
					path: "/home/luca/preventivi",
					repository: false,
					project: null,
					inside: null,
					keys: true,
					programs: false,
					network: false,
				},
			}),
		});
		const sent = async () => {
			await page.waitForFunction(() => window.core.calls.some(([name]) => name === "start_with"));
			const calls_ = await calls(page, "start_with");
			await page.evaluate(() => window.core.calls.splice(0));
			return calls_[0]?.folder;
		};
		const chip = () => page.$("button[aria-label^='Togli la cartella']");

		// Writing and sending asks nothing and says nothing of folders.
		await press(page, "Nuovo lavoro", "nav button");
		await page.waitForSelector("button[aria-label='Lavora in una cartella']");
		expect(await chip()).toBeNull();
		await page.type("textarea", "Scrivi una nota per Sara Riva");
		await page.keyboard.press("Enter");
		expect((await sent()) ?? null).toBeNull();

		// Chosen, its name shows, and it can be taken away.
		await press(page, "Nuovo lavoro", "nav button");
		await page.click("button[aria-label='Lavora in una cartella']");
		await press(page, "sito/home/luca/sito", "[role=menuitemradio]");
		await page.waitForSelector("button[aria-label='Togli la cartella sito']");
		await press(page, "Togli la cartella sito");
		await page.waitForFunction(() => !document.querySelector("button[aria-label^='Togli la cartella']"));

		// A new one: chosen in the system's picker, and shared only on the yes, which names no path.
		await page.click("button[aria-label='Lavora in una cartella']");
		await press(page, "Nuova cartella", "[role^=menuitem]");
		await has(page, "Contiene chiavi o password");
		await page.evaluate(axe.source);
		expect(await violations(page)).toEqual([]);
		await press(page, "Annulla");
		expect(await calls(page, "share_folder")).toEqual([]);
		await page.click("button[aria-label='Lavora in una cartella']");
		await press(page, "Nuova cartella", "[role^=menuitem]");
		await press(page, "Condividi");
		expect(await calls(page, "share_folder")).toEqual([{ language: "it" }]);
		await page.waitForSelector("button[aria-label='Togli la cartella preventivi']");
		await page.type("textarea", "Prepara il preventivo per Giulia Conti");
		await page.keyboard.press("Enter");
		expect(await sent()).toEqual({ computer: PORTATILE.id, path: "/home/luca/preventivi" });

		// The next job starts with none: the one used last is the first of the menu. One that cannot be shared says why.
		await page.evaluate(() => {
			window.core.state.pick = "La tua cartella personale non si affida agli agenti.";
		});
		await press(page, "Nuovo lavoro", "nav button");
		await page.waitForSelector("button[aria-label='Lavora in una cartella']");
		expect(await chip()).toBeNull();
		await page.click("button[aria-label='Lavora in una cartella']");
		await page.waitForSelector("[role=menuitemradio]");
		expect(await page.$eval("[role=menuitemradio]", (item) => item.textContent)).toContain("preventivi");
		await press(page, "Nuova cartella", "[role^=menuitem]");
		await has(page, "La tua cartella personale non si affida agli agenti.");
		await page.done();
	}, 30_000);

	test("a copy that failed and a disk nearly full are said on Today", async () => {
		const page = await open({ state: world({ upkeep: { copy_failed: true, disk_low: true } }) });
		await has(page, "La copia di oggi dei tuoi dati non è riuscita.");
		await has(page, "Il disco di questo computer è quasi pieno");
		await page.evaluate(axe.source);
		expect(await violations(page)).toEqual([]);
		await page.done();
	}, 30_000);

	test("with a computer, agents and an account there is nothing to do first", async () => {
		const page = await open({
			state: world({
				team: { agents: [ELIA, ADA], computers: [PORTATILE] },
				accounts: [{ id: "m1", provider: "anthropic" }],
				here: "connected",
			}),
		});
		await has(page, "Elia");
		const shown = await text(page);
		for (const step of ["Questo computer", "Modelli e account", "Il tuo primo agente"])
			expect(shown).not.toContain(step);
		await page.done();
	}, 30_000);
});
