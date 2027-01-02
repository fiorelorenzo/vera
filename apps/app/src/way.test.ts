// @vitest-environment node
// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* Signing in and out, and the settings of devices. */
import type { Page } from "puppeteer-core";
import { describe, expect, test } from "vitest";
import { announced, calls, has, open, press, serveApp, text, world } from "../test/harness";

serveApp();

const out = { access: { is: "signed_out", note: null } };
const title = (page: Page, name: string) =>
	page.waitForFunction((name) => document.querySelector("h1")?.textContent === name, {}, name);
const settings = async (page: Page) => {
	await press(page, "Il tuo menu");
	await page.click("[role=menu] button:last-child");
	await page.waitForSelector("[data-settings-pages]");
};
const devices = async (page: Page) => {
	await settings(page);
	await press(page, "Dispositivi", "[data-settings-pages] button");
	await has(page, "iPhone");
};

/* What the one who greets is doing: its mood, and whether its eyes are shut. */
const greeter = (page: Page) =>
	page.$eval("main [data-lively]", (face) => ({
		mood: face.getAttribute("data-mood"),
		state: face.getAttribute("data-state"),
		shut: face.querySelectorAll(".eye[data-shut]").length,
	}));
/* Its eyes have opened: they are shut as the screen appears. */
const woken = (page: Page) => page.waitForFunction(() => !document.querySelector("main [data-lively] .eye[data-shut]"));

describe("the way in", () => {
	test("the one who greets wakes, is about each step, and greets on the way into Today", async () => {
		const page = await open({ state: out });
		await woken(page);
		expect(await greeter(page)).toEqual({ mood: null, state: "ready", shut: 0 });
		// It breathes: the whole face, as a layer.
		expect(await page.$eval("main [data-lively]", (face) => face.getAnimations().length)).toBe(1);
		await press(page, "Accedi");
		await title(page, "Continua nel browser");
		expect((await greeter(page)).mood).toBe("curious");
		await page.evaluate(() => window.core.access({ is: "waiting", note: "expired" }));
		await has(page, "Il ritorno dal browser non era più valido");
		expect((await greeter(page)).mood).toBe("sorry");
		await page.evaluate(() => window.core.access({ is: "entering" }));
		await title(page, "Accesso in corso…");
		expect((await greeter(page)).mood).toBe("busy");
		await page.evaluate(() => window.core.access({ is: "signed_in" }));
		// Today is there at once, under the screen that leaves, which takes no press and is not read.
		await page.waitForSelector("nav");
		expect(await page.$eval("main[aria-hidden] [data-lively]", (face) => face.getAttribute("data-mood"))).toBe("glad");
		await page.waitForFunction(() => !document.querySelector("main [data-lively]"));
		await page.done();
	}, 30_000);

	test("for who asked for less motion it is awake and still, and Today comes with no passage", async () => {
		const before = (page: Page) => page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
		const page = await open({ state: out }, { before });
		expect(await greeter(page)).toEqual({ mood: null, state: "ready", shut: 0 });
		expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
		await page.evaluate(() => window.core.access({ is: "entering" }));
		await page.evaluate(() => window.core.access({ is: "signed_in" }));
		await page.waitForSelector("nav");
		expect(await page.$("main [data-lively]")).toBeNull();
		await page.done();
	}, 30_000);

	test("opens the browser in the app's language and theme, waits with a way back, and follows the core", async () => {
		const page = await open({ state: out }, { theme: "dark" });
		await press(page, "Accedi");
		await title(page, "Continua nel browser");
		expect(await calls(page, "sign_in")).toEqual([{ language: "it", theme: "dark" }]);
		await press(page, "Apri di nuovo il browser");
		await page.waitForFunction(() => window.core.calls.filter(([name]) => name === "sign_in").length === 2);
		await page.evaluate(() => window.core.access({ is: "waiting", note: "expired" }));
		await has(page, "Il ritorno dal browser non era più valido");
		await press(page, "Annulla");
		await title(page, "Il tuo primo agente ti aspetta");
		// The core says what becomes of it: the link, then the app.
		await page.evaluate(() => window.core.access({ is: "entering" }));
		await title(page, "Accesso in corso…");
		await page.evaluate(() => window.core.access({ is: "signed_in" }));
		await page.waitForSelector("nav");
		await page.done();
	}, 30_000);

	test.each([
		["offline", "Il server non risponde"],
		["no_server", "non sa a quale server collegarsi"],
		["browser", "non ha aperto il browser"],
		["keychain", "portachiavi"],
		["later", "Troppi tentativi"],
	])(
		"says what to do when signing in fails with %s",
		async (failure, said) => {
			const page = await open({ state: out, fails: { sign_in: failure } });
			await press(page, "Accedi");
			await has(page, said);
			await announced(page, await page.$eval("[data-tone=warning] p", (e) => e.textContent as string));
			await page.done();
		},
		30_000,
	);

	test("says why the person was signed out", async () => {
		const page = await open({ state: world() });
		await page.waitForSelector("nav li");
		await page.evaluate(() => window.core.access({ is: "signed_out", note: "ended" }));
		await has(page, "la copia su questo dispositivo è stata cancellata");
		expect(await text(page)).not.toContain("Catalogo di primavera");
		await page.done();
	}, 30_000);
});

describe("settings", () => {
	test("is the list of pages on a phone and one page at a time, and back goes back", async () => {
		const page = await open({ state: world() }, { width: 390 });
		await settings(page);
		expect(await page.$eval("[data-settings-pages]", (e) => e.getClientRects().length)).toBe(1);
		expect(await text(page)).not.toContain("iPhone");
		await press(page, "Accesso", "[data-settings-pages] button");
		await has(page, "luca@example.com");
		expect(await page.$eval("[data-settings-pages]", (e) => e.getClientRects().length)).toBe(0);
		await press(page, "Indietro");
		await page.waitForFunction(() => document.querySelector("[data-settings-pages]")?.getClientRects().length);
		await press(page, "Indietro");
		await title(page, "Vera");
		await page.waitForSelector("nav li");
		await page.done();
	}, 30_000);

	test("shows the list beside the first page where there is room, searches it, and one back leaves", async () => {
		const page = await open({ state: world() });
		await settings(page);
		// The first page of the list is the one on show.
		await has(page, "Nessun account collegato");
		await press(page, "Accesso", "[data-settings-pages] button");
		await has(page, "Gestisci");
		await press(page, "Dispositivi", "[data-settings-pages] button");
		await page.type("input[type=search]", "passkey");
		expect(await page.$$eval("[data-settings-pages] li", (all) => all.map((e) => e.textContent))).toEqual(["Accesso"]);
		await page.type("input[type=search]", " nothing");
		await has(page, "Nessuna pagina parla di questo");
		await press(page, "Chiudi");
		await title(page, "Vera");
		await page.done();
	}, 30_000);

	test("the ways of signing in are changed on the server's page, opened in the app's language and theme", async () => {
		const page = await open({ state: world() }, { theme: "dark" });
		await settings(page);
		await press(page, "Accesso", "[data-settings-pages] button");
		await has(page, "2 passkey");
		await has(page, "non collegato");
		await press(page, "Gestisci nel browser");
		expect(await calls(page, "open_ways")).toEqual([{ language: "it", theme: "dark" }]);
		await page.done();
	}, 30_000);
});

describe("devices", () => {
	test("signing out another device asks first, then asks about its computers one by one", async () => {
		const page = await open({
			state: world({
				letIn: {
					d2: [
						{ id: "k1", name: "Server di casa" },
						{ id: "k2", name: "Portatile" },
					],
				},
			}),
		});
		await devices(page);
		expect(await page.$$eval("ul[aria-label='Dove hai fatto l\\'accesso'] li", (all) => all[0]?.textContent)).toContain(
			"Questo dispositivo",
		);
		await press(page, "Scollega iPhone");
		await page.waitForSelector("dialog[open]");
		expect(await calls(page, "sign_out_device")).toEqual([]);
		await press(page, "Scollega", "dialog[open] button");
		await has(page, "Server di casa");
		expect(await text(page)).not.toContain("Portatile");
		await press(page, "Rimuovilo");
		await has(page, "Portatile");
		await press(page, "Tienilo");
		await page.waitForFunction(() => !document.querySelector("[aria-labelledby=decide]"));
		expect(await calls(page, "sign_out_device")).toEqual([{ device: "d2", name: "iPhone" }]);
		expect(await calls(page, "remove_computer")).toEqual([{ computer: "k1", name: "Server di casa" }]);
		expect(await text(page)).not.toContain("iPhone");
		await page.done();
	}, 30_000);

	test("a computer that could not be removed is still there to remove, also after leaving settings", async () => {
		const page = await open({
			state: world({ letIn: { d2: [{ id: "k1", name: "Server di casa" }] } }),
			refuse: { remove_computer: "offline" },
		});
		await devices(page);
		await press(page, "Scollega iPhone");
		await press(page, "Scollega", "dialog[open] button");
		await has(page, "Rimuovere anche il computer?");
		await press(page, "Rimuovilo");
		await has(page, "Il server non risponde");
		await press(page, "Chiudi");
		await title(page, "Vera");
		await settings(page);
		await press(page, "Dispositivi", "[data-settings-pages] button");
		await has(page, "Server di casa");
		await has(page, "Il server non risponde");
		await page.done();
	}, 30_000);

	test("a device that was not signed out says so until it is done or given up", async () => {
		const page = await open({ state: world(), refuse: { sign_out_device: "later" } });
		await devices(page);
		await press(page, "Scollega iPhone");
		await press(page, "Scollega", "dialog[open] button");
		await has(page, "Troppi tentativi");
		// The list is read again, and what was not done stays said.
		await page.evaluate(() => dispatchEvent(new Event("focus")));
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(await text(page)).toContain("Troppi tentativi");
		await page.done();
	}, 30_000);

	test("lists the computers with what they lack, and removes one only after asking", async () => {
		const page = await open({
			state: world({
				computers: [
					{
						id: "k1",
						name: "Server di casa",
						on: false,
						since: 0,
						missing: { missing: "bubblewrap" },
						machine: {
							engine_missing: "omp non si scarica in /srv/omp",
							update_failed: "0.2.0",
							folders: [
								{ path: "/srv/progetti", work: false, usual: false, missing: true, not_shared: null },
								{ path: "/srv/dati", work: false, usual: false, missing: false, not_shared: "socket" },
							],
						},
					},
				],
				todo: { pending: [], kept: 1 },
			}),
		});
		await devices(page);
		for (const said of [
			"Non raggiungibile dal",
			"Vera chiederà conferma ogni volta",
			"omp non si scarica",
			"/srv/progetti non c'è più",
			"/srv/dati non è condivisa: contiene un socket",
			"resta la versione di prima: 0.2.0",
		])
			await has(page, said);
		await press(page, "Rimuovi Server di casa");
		expect(await calls(page, "remove_computer")).toEqual([]);
		await press(page, "Rimuovi", "dialog[open] button");
		await announced(page, "Computer rimosso.");
		await page.waitForFunction(() => !document.body.innerText.includes("Server di casa"));
		await has(page, "la copia di un altro account");
		await press(page, "Cancellala");
		await press(page, "Cancellala", "dialog[open] button");
		await page.waitForFunction(() => !document.body.innerText.includes("un altro account"));
		await page.done();
	}, 30_000);

	test("a copy that does not open can be left behind, after saying what is lost", async () => {
		const page = await open({ state: { access: { is: "stopped", problem: "wrong_key" } } });
		await press(page, "Esci");
		await has(page, "vanno persi");
		expect(await calls(page, "sign_out")).toEqual([]);
		await press(page, "Esci", "dialog[open] button");
		await has(page, "Accedi dal browser");
		await page.done();
	}, 30_000);

	test("the menu says who is signed in, and the title takes the focus in and out of settings", async () => {
		const page = await open({ state: world() });
		await press(page, "Il tuo menu");
		await has(page, "luca@example.com");
		await page.click("[role=menu] button:last-child");
		await page.waitForFunction(() => document.activeElement?.tagName === "H1");
		await page.done();
	}, 30_000);

	test("signing out here says what has not left, and only then erases", async () => {
		const page = await open({
			state: world({
				connection: "offline",
				drafts: { c1: "Bozza" },
				messages: { c2: [{ id: "m5", author: { kind: "person", id: "luca" }, at: 0, text: "x", state: "waiting" }] },
			}),
		});
		await devices(page);
		await press(page, "Esci da questo dispositivo");
		await has(page, "1 messaggio non è ancora partito e andrà perso");
		await has(page, "1 bozza andrà persa");
		await press(page, "Annulla", "dialog[open] button");
		expect(await calls(page, "sign_out")).toEqual([]);
		await press(page, "Esci da questo dispositivo");
		await press(page, "Esci", "dialog[open] button");
		await title(page, "Il tuo primo agente ti aspetta");
		await has(page, "Accedi dal browser");
		expect(await calls(page, "sign_out")).toHaveLength(1);
		await page.done();
	}, 30_000);

	test("offline, this device can still be left", async () => {
		const page = await open({ state: world(), fails: { devices: "offline" } });
		await settings(page);
		await press(page, "Dispositivi", "[data-settings-pages] button");
		await has(page, "Il server non risponde");
		await press(page, "Esci da questo dispositivo");
		await press(page, "Esci", "dialog[open] button");
		await has(page, "Accedi dal browser");
		await page.done();
	}, 30_000);

	test("a computer is let in only after its name, place and time are seen", async () => {
		const page = await open({
			state: world({
				codes: {
					"ABCD-EFGH": { request: "r1", name: "Server di casa", address: "192.0.2.14", asked_at: Date.now() },
				},
			}),
		});
		await devices(page);
		const code = 'input[autocapitalize="characters"]';
		await page.type(code, "WRONG");
		await page.keyboard.press("Enter");
		await has(page, "Codice non valido o scaduto");
		await page.$eval(code, (e) => (e as HTMLInputElement).select());
		await page.type(code, "ABCD-EFGH");
		await page.keyboard.press("Enter");
		await has(page, "192.0.2.14");
		expect(await calls(page, "approve_computer")).toEqual([]);
		await press(page, "Fallo entrare");
		await has(page, "Server di casa è collegato.");
		expect(await calls(page, "approve_computer")).toEqual([{ request: "r1" }]);
		await page.done();
	}, 30_000);

	test("a computer that is on with its work folder gone names the folder, and is not called unreachable", async () => {
		const gone = "the folder the agents work in is not there: /srv/lavoro";
		const page = await open({
			state: world({
				computers: [
					{
						id: "k1",
						name: "Server di casa",
						on: false,
						waiting: true,
						since: 0,
						missing: null,
						machine: {
							engine_missing: gone,
							update_failed: null,
							folders: [{ path: "/srv/lavoro", work: true, usual: true, missing: true, not_shared: null }],
						},
					},
				],
			}),
		});
		await devices(page);
		await has(page, "Acceso, ma non può ancora lavorare");
		await has(page, "/srv/lavoro non c'è più");
		expect(await text(page)).not.toContain("Non raggiungibile");
		expect(await text(page)).not.toContain(gone);
		await page.done();
	}, 30_000);

	test("no to a request that is over does not claim it was refused", async () => {
		const page = await open({
			state: world({
				codes: {
					"ABCD-EFGH": { request: "r1", name: "Server di casa", address: "192.0.2.14", asked_at: Date.now() },
				},
			}),
			fails: { refuse_computer: "expired" },
		});
		await devices(page);
		await page.type('input[autocapitalize="characters"]', "ABCD-EFGH");
		await page.keyboard.press("Enter");
		await has(page, "Nome e sistema li dichiara il computer");
		await has(page, "Visto dal server");
		await press(page, "No");
		await has(page, "La richiesta non è più aperta");
		expect(await text(page)).not.toContain("non è entrato");
		await page.done();
	}, 30_000);

	test("shows the system and what it lacks, and says no to the server", async () => {
		const page = await open({
			state: world({
				codes: {
					"ABCD-EFGH": {
						request: "r1",
						name: "Server di casa",
						system: "Debian 13",
						missing: { missing: "bubblewrap" },
						address: "192.0.2.14",
						asked_at: Date.now(),
					},
				},
			}),
		});
		await devices(page);
		await page.type('input[autocapitalize="characters"]', "ABCD-EFGH");
		await page.keyboard.press("Enter");
		await has(page, "Debian 13");
		await has(page, "Vera chiederà conferma ogni volta");
		await press(page, "No");
		await announced(page, "Server di casa non è entrato.");
		expect(await calls(page, "refuse_computer")).toEqual([{ request: "r1" }]);
		expect(await calls(page, "approve_computer")).toEqual([]);
		await page.done();
	}, 30_000);
});
