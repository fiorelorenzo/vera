// @vitest-environment node
// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* What is still missing before a first answer: this computer, a model account and a first agent. And a new agent,
   from the top on a desktop and from the list of agents on a phone. It comes ready, with a name and a look. */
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
		await has(page, "Avvio");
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

	test("the first agent comes ready, and one press makes it and greets from its chat", async () => {
		const page = await open({ state: world(bare) });
		await has(page, "Il tuo primo agente");
		await press(page, "Nuovo agente", "header button");
		await page.waitForSelector("input[maxlength='12']");
		await page.evaluate(axe.source);
		expect(await violations(page)).toEqual([]);
		await press(page, "Crea Vera");
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Vera");
		await has(page, "Ciao, sono Vera.");
		expect(await calls(page, "create_agent")).toEqual([
			{ name: "Vera", look: { colour: "yellow", character: "pebble" } },
		]);
		expect(await violations(page)).toEqual([]);
		// Something to try is one press: the words leave, and the greeting has done its part.
		await press(page, "Scrivi una mail");
		await page.waitForFunction(() => !document.body.innerText.includes("Ciao, sono Vera."));
		expect(await calls(page, "retry")).toMatchObject([{ text: expect.stringContaining("preventivo") }]);
		// Back goes to Today, not to the form.
		await page.goBack();
		await page.waitForFunction(() => document.querySelector("header [aria-current=page]")?.textContent === "Oggi");
		expect(await text(page)).not.toContain("Il tuo primo agente");
		await page.done();
	}, 30_000);

	test("writing over the name or touching a look changes the suggestion", async () => {
		const page = await open({ state: world(bare) });
		await press(page, "Nuovo agente", "header button");
		// The name is selected: what is typed takes its place.
		await page.waitForFunction(() => document.activeElement?.getAttribute("maxlength") === "12");
		await page.keyboard.type("Nina");
		await page.click("input[aria-label='Gufetto']");
		await page.click("input[aria-label='Verde']");
		// Another look is asked: what was written stays. So does the focus coming back to it.
		await press(page, "Un altro");
		await page.focus("input[maxlength='12']");
		await page.keyboard.press("End");
		await page.$eval("input[maxlength='12']", (field) => {
			field.blur();
			field.focus();
		});
		await page.keyboard.type("!");
		await page.keyboard.press("Backspace");
		await page.click("input[aria-label='Gufetto']");
		await page.click("input[aria-label='Verde']");
		await press(page, "Crea Nina");
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Nina");
		expect(await calls(page, "create_agent")).toEqual([{ name: "Nina", look: { colour: "green", character: "owl" } }]);
		await page.done();
	}, 30_000);

	test("on a phone a tap on the suggested name selects it, and the essential needs no scrolling", async () => {
		const page = await open({ state: world(bare) }, { width: 390, height: 780 });
		await page.click("header button[aria-haspopup='dialog']");
		await press(page, "Nuovo agente", "dialog button");
		const name = await page.waitForSelector("input[maxlength='12']");
		const bottom = await page.$eval("form button[type=submit]", (button) => button.getBoundingClientRect().bottom);
		expect(bottom).toBeLessThan(780);
		await name?.tap();
		await page.keyboard.type("Marta");
		expect(await name?.evaluate((field) => (field as HTMLInputElement).value)).toBe("Marta");
		await page.done();
	}, 30_000);

	test("a try that was taken back can be pressed again", async () => {
		const page = await open({ state: world(bare) });
		await press(page, "Nuovo agente", "header button");
		await press(page, "Crea Vera");
		await has(page, "Ciao, sono Vera.");
		await page.evaluate(() => window.core.connection("offline"));
		await press(page, "Fai la lista della settimana");
		await page.waitForFunction(() => !document.body.innerText.includes("Ciao, sono Vera."));
		// Taken back while it waits, as a person does with a message that has not left.
		await page.evaluate(() => {
			const [conversation, [message]] = Object.entries(window.core.state.messages).find(([id]) =>
				id.startsWith("chat-"),
			) as [string, { id: string }[]];
			const core = (window as unknown as { __TAURI_INTERNALS__: { invoke(c: string, a: object): Promise<unknown> } })
				.__TAURI_INTERNALS__;
			return core.invoke("dismiss", {
				asked: { kind: "message", conversation, message: (message as { id: string }).id },
			});
		});
		await has(page, "Ciao, sono Vera.");
		await press(page, "Fai la lista della settimana");
		expect(await calls(page, "retry")).toHaveLength(2);
		await page.done();
	}, 30_000);

	test("a further agent comes with a name and a look nobody has, and another pair on asking", async () => {
		const page = await open({ state: world({ team: { agents: [ELIA, ADA], computers: [PORTATILE] } }) });
		await press(page, "Nuovo agente", "header button");
		const shown = () =>
			page.evaluate(() => ({
				name: (document.querySelector("input[maxlength='12']") as HTMLInputElement).value,
				look: [...document.querySelectorAll<HTMLInputElement>("fieldset input:checked")].map((one) =>
					one.getAttribute("aria-label"),
				),
			}));
		await page.waitForSelector("input[maxlength='12']");
		const first = await shown();
		expect(["Ada", "Elia", "Vera"]).not.toContain(first.name);
		// Ada is a yellow pebble and Elia a coral shell.
		for (const taken of ["Giallo", "Corallo", "Ciottolo", "Conchiglia"]) expect(first.look).not.toContain(taken);
		await press(page, "Un altro");
		const second = await shown();
		expect(second.name).not.toBe(first.name);
		expect(second.look).not.toEqual(first.look);
		expect(["Ada", "Elia", "Vera"]).not.toContain(second.name);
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
