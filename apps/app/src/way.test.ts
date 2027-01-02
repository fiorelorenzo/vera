// @vitest-environment node
// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* Getting in and out, the new device and its yes, the fingerprint, and the settings of devices. */
import type { Page } from "puppeteer-core";
import { describe, expect, test } from "vitest";
import { announced, atWork, calls, has, open, press, serveApp, text, world } from "../test/harness";

serveApp();

const out = { access: { is: "signed_out", note: null, invited: false } };
const GOOGLE = "Continua con Google";
/* An account as the server says it of a device that is in. */
const ME = {
	id: "luca",
	name: "Luca Ferri",
	email: "luca@example.com",
	passkeys: 2,
	local: false,
	codes_left: 8,
	code_used_at: null,
	held_until: null,
	another: false,
	waiting: [],
};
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
		await press(page, GOOGLE);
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
		await press(page, GOOGLE);
		await title(page, "Continua nel browser");
		expect(await calls(page, "sign_in_outside")).toEqual([{ language: "it", theme: "dark" }]);
		await press(page, "Apri di nuovo il browser");
		await page.waitForFunction(() => window.core.calls.filter(([name]) => name === "sign_in_outside").length === 2);
		await page.evaluate(() => window.core.access({ is: "waiting", note: "expired" }));
		await has(page, "Il ritorno dal browser non era più valido");
		await press(page, "Annulla");
		await title(page, "Crea il tuo account");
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
			const page = await open({ state: out, fails: { sign_in_outside: failure } });
			await press(page, GOOGLE);
			await has(page, said);
			await announced(page, await page.$eval("[data-tone=warning] p", (e) => e.textContent as string));
			await page.done();
		},
		30_000,
	);

	test("six numbers get a person in, and a wrong one is said plainly", async () => {
		const page = await open({ state: out });
		await page.type("input[type=email]", "luca@example.com");
		await press(page, "Continua");
		await title(page, "Controlla la mail");
		await has(page, "Abbiamo mandato 6 numeri a luca@example.com");
		expect(await calls(page, "ask_numbers")).toEqual([{ email: "luca@example.com", language: "it" }]);
		// One field for the six, which the system may fill from the mail.
		const field = "input[autocomplete=one-time-code]";
		expect(await page.$$eval("input", (all) => all.length)).toBe(1);
		// The same again only after a wait, so that nobody is mailed without end.
		expect(await page.$$eval("button", (all) => all.find((b) => b.textContent?.startsWith("Puoi"))?.disabled)).toBe(
			true,
		);
		await page.type(field, "111111");
		await has(page, "I numeri non sono giusti");
		// They stay to be compared with the mail, and the next ones take their place.
		expect(await page.$eval(field, (e) => (e as HTMLInputElement).value)).toBe("111111");
		await page.type(field, "123456");
		await page.waitForSelector("nav");
		expect(await calls(page, "type_numbers")).toEqual([
			{ code: "111111", name: null },
			{ code: "123456", name: null },
		]);
		await page.done();
	}, 30_000);

	test("a wrong address is changed without losing the place, and somebody new is asked their name", async () => {
		const page = await open({ state: { ...out, newcomer: true } });
		await page.type("input[type=email]", "paolo@exmaple.com");
		await press(page, "Continua");
		await title(page, "Controlla la mail");
		await press(page, "Cambia indirizzo");
		await title(page, "Crea il tuo account");
		expect(await page.$eval("input[type=email]", (e) => (e as HTMLInputElement).value)).toBe("paolo@exmaple.com");
		expect(await calls(page, "forget_numbers")).toHaveLength(1);
		await page.$eval("input[type=email]", (e) => (e as HTMLInputElement).select());
		await page.type("input[type=email]", "paolo@example.com");
		await press(page, "Continua");
		await page.type("input[autocomplete=one-time-code]", "123456");
		await title(page, "Come ti chiami?");
		await page.type("input[autocomplete=name]", "Paolo Greco");
		await press(page, "Entra");
		await page.waitForSelector("nav");
		expect((await calls(page, "type_numbers")).at(-1)).toEqual({ code: "123456", name: "Paolo Greco" });
		await page.done();
	}, 30_000);

	test("numbers sent before the app was closed are still asked for", async () => {
		const waiting = { mail: true, outside: null, finger: null, numbers_sent_to: "sara@example.com" };
		const page = await open({ state: { ...out, entrance: waiting } });
		await title(page, "Controlla la mail");
		await has(page, "sara@example.com");
		await page.done();
	}, 30_000);

	test("an invitation says who invites and to what, with the address it was sent to", async () => {
		const page = await open({
			state: {
				access: { is: "signed_out", note: null, invited: true },
				invitation: { email: "giulia@example.com", team: "Studio Nord", by: "Luca Ferri" },
			},
		});
		await title(page, "Studio Nord");
		await has(page, "Luca Ferri ti ha invitato in");
		await has(page, "Chat e password restano solo tue.");
		expect(await page.$eval("input[type=email]", (e) => (e as HTMLInputElement).value)).toBe("giulia@example.com");
		await page.done();
	}, 30_000);

	test("with a fingerprint kept here it is one press, and the mail is one more", async () => {
		const kept = { mail: true, outside: "Google", finger: "Luca Ferri", numbers_sent_to: null };
		const page = await open({ state: { ...out, entrance: kept } });
		await title(page, "Rieccoti, Luca Ferri");
		await press(page, "Entra con l'impronta");
		await title(page, "Continua nel browser");
		expect(await calls(page, "sign_in")).toHaveLength(1);
		await press(page, "Annulla");
		await press(page, "Usa la mail");
		await title(page, "Crea il tuo account");
		await page.done();
	}, 30_000);

	test("a server with no Google and no mail offers only what it has", async () => {
		const neither = { mail: false, outside: null, finger: null, numbers_sent_to: null };
		const page = await open({ state: { ...out, entrance: neither } });
		await has(page, "Questo server non manda mail e non ha Google");
		expect(await page.$("input")).toBeNull();
		await page.done();
	}, 30_000);

	test("says why the person was signed out", async () => {
		const page = await open({ state: world() });
		await page.waitForSelector("nav li");
		await page.evaluate(() => window.core.access({ is: "signed_out", note: "ended", invited: false }));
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
		// The arrow says where it goes, and Escape and the system's back do what it does.
		for (const leave of [
			() => press(page, "Torna alle impostazioni"),
			() => page.keyboard.press("Escape"),
			() => page.goBack(),
		]) {
			await leave();
			await page.waitForFunction(() => document.querySelector("[data-settings-pages]")?.getClientRects().length);
			await press(page, "Accesso", "[data-settings-pages] button");
			await has(page, "luca@example.com");
		}
		await press(page, "Torna alle impostazioni");
		await press(page, "Torna a Vera");
		await title(page, "Vera");
		await page.waitForSelector("nav li");
		await page.done();
	}, 30_000);

	test("has one way back, no cross and nothing of the app over it, whatever way it was opened", async () => {
		for (const leave of ["arrow", "Escape", "system"] as const) {
			const page = await open({ state: world() });
			await press(page, "Il tuo menu");
			// From the menu straight to a page: one step, and one back leaves.
			await page.click("[role=menu] button:first-child");
			await has(page, "Usa l'impronta");
			expect(await page.$("[aria-label='Chiudi']")).toBeNull();
			expect(await page.$eval("header [aria-label='Il tuo menu']", (e) => (e as HTMLElement).offsetParent)).toBeNull();
			expect(
				await page.$$eval("[data-way-back]", (all) => all.filter((e) => (e as HTMLElement).offsetParent).length),
			).toBe(1);
			if (leave === "arrow") await press(page, "Torna a Vera");
			else if (leave === "Escape") await page.keyboard.press("Escape");
			else await page.goBack();
			await title(page, "Vera");
			await page.done();
		}
	}, 60_000);

	test("shows the list beside the first page where there is room, searches it, and one back leaves", async () => {
		const page = await open({ state: world() });
		await settings(page);
		// The first page of the list is the one on show.
		await has(page, "Collega il tuo primo account");
		await press(page, "Accesso", "[data-settings-pages] button");
		await has(page, "Usa l'impronta");
		await press(page, "Dispositivi", "[data-settings-pages] button");
		await page.type("input[type=search]", "yolo");
		await page.click("[aria-label=Risultati] button");
		// The page it is on, with it marked and under the keys.
		await page.waitForFunction(() => document.activeElement?.closest("[data-found]"));
		expect(await page.$eval("[data-found]", (e) => e.getAttribute("data-setting"))).toBe("yolo");
		await page.type("input[type=search]", " nothing");
		await has(page, "Nessun risultato.");
		// Escape empties the search first, and then leaves.
		await page.keyboard.press("Escape");
		expect(await page.$eval("input[type=search]", (e) => (e as HTMLInputElement).value)).toBe("");
		await page.keyboard.press("Escape");
		await title(page, "Vera");
		await page.done();
	}, 30_000);

	test("a rule is taken back in its row, by the keys, with no window over the page", async () => {
		const rule = {
			id: "k1",
			act: { act: "command", line: "pnpm test" },
			folder: "/srv/studio-nord",
			computer: "Portatile",
			agent: "Elia",
			until: Date.UTC(2027, 1, 1),
			used: 0,
		};
		const page = await open({ state: world({ rules: [rule] }) }, { width: 390 });
		await settings(page);
		await press(page, "Permessi", "[data-settings-pages] button");
		await has(page, "Senza chiedere");
		await page.focus("[aria-label='Togli la regola: pnpm test']");
		await page.keyboard.press("Enter");
		await announced(page, "Regola tolta.");
		expect(await calls(page, "forget_rule")).toHaveLength(1);
		expect(await page.$("dialog[open]")).toBeNull();
		expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Senza chiedere");
		await page.done();
	}, 30_000);

	test("the fingerprint is kept and taken away here, and codes are made with numbers", async () => {
		const page = await open({ state: world() });
		await settings(page);
		await press(page, "Accesso", "[data-settings-pages] button");
		await has(page, "luca@example.com");
		await press(page, "Usa l'impronta");
		await page.evaluate(() => dispatchEvent(new Event("focus")));
		await has(page, "Salvata il");
		await press(page, "Togli l'impronta");
		await press(page, "Togli", "[data-inline] button");
		await page.waitForFunction(() => !document.body.innerText.includes("Salvata il"));
		expect(await calls(page, "remove_passkey")).toHaveLength(1);
		await press(page, "Crea codici");
		await has(page, "Abbiamo mandato 6 numeri a luca@example.com");
		await page.type("[data-inline] input", "123456");
		await has(page, "AB2C-DE3F-GH4J");
		await press(page, "Li ho salvati", "[data-inline] button");
		await page.waitForFunction(() => !document.querySelector("[data-inline]"));
		await page.done();
	}, 30_000);

	test("a device that is new says until when it waits, and changes nothing of who gets in", async () => {
		const held = { ...ME, held_until: Date.UTC(2027, 0, 9, 12), another: true };
		const page = await open({ state: world({ account_of: held }) });
		await has(page, "Password e account collegati sono chiusi fino al 9 gennaio.");
		await has(page, "dì di sì da un tuo dispositivo");
		await devices(page);
		expect(await page.$("[aria-label='Scollega iPhone']")).toBeNull();
		await page.done();
	}, 30_000);

	test("a new device waits for a yes, said on a device of before", async () => {
		const phone = {
			id: "d2",
			name: "iPhone",
			kind: "phone",
			used_at: 0,
			made_at: 0,
			current: false,
			held_until: Date.UTC(2027, 0, 9),
			system: "iphone",
			same_network: false,
		};
		const page = await open({ state: world({ account_of: { ...ME, waiting: [phone] } }) });
		await has(page, "iPhone è entrato con la tua mail");
		// Nothing opens by itself, and once asked for no button of it has the focus: a key says nothing.
		expect(await page.$("dialog[open]")).toBeNull();
		await press(page, "Vedi");
		await has(page, "È il tuo nuovo telefono?");
		await has(page, "Sistema: iPhone. È entrato da una rete diversa da quella di questo dispositivo.");
		expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("P");
		await page.keyboard.press("Enter");
		await page.keyboard.press("Space");
		expect(await calls(page, "admit_device")).toEqual([]);
		await press(page, "Sì, è mio", "dialog[open] button");
		await page.waitForFunction(() => !document.querySelector("dialog[open]"));
		expect(await calls(page, "admit_device")).toEqual([{ device: "d2" }]);
		await page.done();
	}, 30_000);

	test("the fingerprint is offered once after the first job, and not again after not now", async () => {
		const done = { ...world().conversations[0], stands: "done" };
		const page = await open({ state: world({ conversations: [done] }) });
		await has(page, "Vuoi entrare con l'impronta la prossima volta?");
		// A line, not a dialog: whoever is typing keeps their keys.
		expect(await page.$("dialog[open]")).toBeNull();
		await press(page, "Vedi");
		await press(page, "Non ora", "dialog[open] button");
		await page.waitForFunction(() => !document.querySelector("dialog[open]"));
		await page.reload();
		await page.waitForSelector("nav li");
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(await page.evaluate(() => document.body.innerText)).not.toContain("la prossima volta");
		expect(await calls(page, "save_finger")).toEqual([]);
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
		await page.waitForSelector("[data-inline]");
		expect(await calls(page, "sign_out_device")).toEqual([]);
		await press(page, "Scollega", "[data-inline] button");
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
		await press(page, "Scollega", "[data-inline] button");
		await has(page, "Rimuovere anche il computer?");
		await press(page, "Rimuovilo");
		await has(page, "Il server non risponde");
		await press(page, "Torna a Vera");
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
		await press(page, "Scollega", "[data-inline] button");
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
		await press(page, "Rimuovi", "[data-inline] button");
		await announced(page, "Computer rimosso.");
		await page.waitForFunction(() => !document.body.innerText.includes("Server di casa"));
		await has(page, "la copia di un altro account");
		await press(page, "Cancellala");
		await press(page, "Cancellala", "[data-inline] button");
		await page.waitForFunction(() => !document.body.innerText.includes("un altro account"));
		await page.done();
	}, 30_000);

	test("a copy that does not open can be left behind, after saying what is lost", async () => {
		const page = await open({ state: { access: { is: "stopped", problem: "wrong_key" } } });
		await press(page, "Esci");
		await has(page, "vanno persi");
		expect(await calls(page, "sign_out")).toEqual([]);
		await press(page, "Esci", "dialog[open] button");
		await title(page, "Crea il tuo account");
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
		await press(page, "Annulla", "[data-inline] button");
		expect(await calls(page, "sign_out")).toEqual([]);
		await press(page, "Esci da questo dispositivo");
		await press(page, "Esci", "[data-inline] button");
		await title(page, "Crea il tuo account");
		expect(await calls(page, "sign_out")).toHaveLength(1);
		await page.done();
	}, 30_000);

	test("offline, this device can still be left", async () => {
		const page = await open({ state: world(), fails: { devices: "offline" } });
		await settings(page);
		await press(page, "Dispositivi", "[data-settings-pages] button");
		await has(page, "Il server non risponde");
		await press(page, "Esci da questo dispositivo");
		await press(page, "Esci", "[data-inline] button");
		await title(page, "Crea il tuo account");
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
		await press(page, "Collega un computer");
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
		await press(page, "Collega un computer");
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
		await press(page, "Collega un computer");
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

/* A paste as the system does it: the field is told first, and inserts by itself only when nothing else did. */
const paste = (page: Page, selector: string, copied: string) =>
	page.$eval(
		selector,
		(field, copied) => {
			(field as HTMLInputElement).focus();
			const data = new DataTransfer();
			data.setData("text/plain", copied);
			const told = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
			if (field.dispatchEvent(told)) document.execCommand("insertText", false, copied);
		},
		copied,
	);

describe("no dead end, and nothing lost", () => {
	const six = "input[autocomplete=one-time-code]";
	const mailed = { mail: true, outside: "Google", finger: null, numbers_sent_to: "luca@example.com" };

	test("a name that cannot be given is left: there is a way back", async () => {
		const page = await open({ state: { access: { is: "naming" } }, fails: { name_newcomer: "expired" } });
		await page.type("input[autocomplete=name]", "Sara Riva");
		await press(page, "Entra");
		await has(page, "Ricomincia da capo");
		await press(page, "Indietro");
		await title(page, "Crea il tuo account");
		expect(await calls(page, "cancel_sign_in")).toHaveLength(1);
		await page.done();
	}, 30_000);

	test("an invitation and the fingerprint screen are left too", async () => {
		const invited = await open({
			state: {
				access: { is: "signed_out", note: null, invited: true },
				entrance: { ...mailed, numbers_sent_to: null },
				invitation: { email: "giulia@example.com", team: "Studio Nord", by: "Luca Ferri" },
			},
		});
		await has(invited, "Studio Nord");
		await press(invited, "Lascia l'invito");
		await title(invited, "Crea il tuo account");
		await has(invited, "riapri il link nella mail");
		await invited.done();
		const kept = await open({
			state: { ...out, entrance: { ...mailed, numbers_sent_to: null, finger: "Luca Ferri" } },
		});
		await press(kept, "Usa la mail");
		await press(kept, "Indietro");
		await title(kept, "Rieccoti, Luca Ferri");
		await kept.done();
	}, 30_000);

	test("the numbers are corrected at their end, wherever the press fell", async () => {
		const page = await open({ state: { ...out, entrance: mailed } });
		await page.type(six, "12345");
		await page.keyboard.press("Home");
		await new Promise((resolve) => setTimeout(resolve, 100));
		await page.type(six, "6");
		await page.waitForSelector("nav");
		expect(await calls(page, "type_numbers")).toEqual([{ code: "123456", name: null }]);
		await page.done();
	}, 30_000);

	test("six numbers pasted over a few typed ones take their place", async () => {
		const page = await open({ state: { ...out, entrance: mailed } });
		await page.type(six, "99");
		await paste(page, six, "123 456");
		await page.waitForSelector("nav");
		expect(await calls(page, "type_numbers")).toEqual([{ code: "123456", name: null }]);
		await page.done();
	}, 30_000);

	test("the limit of the day does not promise minutes", async () => {
		const page = await open({
			state: { ...out, entrance: { ...mailed, numbers_sent_to: null } },
			fails: { ask_numbers: "later" },
		});
		await page.type("input[type=email]", "luca@example.com");
		await press(page, "Continua");
		await has(page, "domani");
		await page.done();
	}, 30_000);

	test("a device that waits is announced once, however often the account is read", async () => {
		const phone = { id: "d2", name: "iPhone", kind: "phone", used_at: 0, made_at: 0, current: false, held_until: 1 };
		const page = await open({ state: world({ account_of: { ...ME, waiting: [phone] } }) });
		await announced(page, "È il tuo nuovo telefono?");
		await page.evaluate(() => {
			const times = () => {
				for (const region of document.querySelectorAll('[role="status"]')) {
					if (region.textContent === "") (window as unknown as { again: boolean }).again = true;
				}
			};
			new MutationObserver(times).observe(document.body, { subtree: true, childList: true, characterData: true });
		});
		const reads = (await calls(page, "account")).length;
		await page.evaluate(() => window.dispatchEvent(new Event("focus")));
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect((await calls(page, "account")).length).toBeGreaterThan(reads);
		expect(await page.evaluate(() => (window as unknown as { again?: boolean }).again)).toBeUndefined();
		await page.done();
	}, 30_000);

	test("codes shown once stay until the person says done", async () => {
		const page = await open({ state: world({ account_of: ME }) });
		await settings(page);
		await press(page, "Accesso", "[data-settings-pages] button");
		await has(page, "luca@example.com");
		await press(page, "Crea codici");
		await page.waitForSelector(`[data-inline] ${six}`);
		await page.type(`[data-inline] ${six}`, "111111");
		// Said also to whoever does not see the screen.
		await announced(page, "I numeri non sono giusti. Controlla l'ultima mail.");
		await page.type(`[data-inline] ${six}`, "123456");
		await has(page, "AB2C-DE3F-GH4J");
		await page.keyboard.press("Escape");
		await page.keyboard.press("Escape");
		await page.mouse.click(5, 5);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(await text(page)).toContain("AB2C-DE3F-GH4J");
		await press(page, "Li ho salvati", "[data-inline] button");
		await page.waitForFunction(() => !document.querySelector("[data-inline]"));
		await page.done();
	}, 30_000);

	test("nothing leads away from codes until they are said to be saved, and a closed app says they were not", async () => {
		const page = await open({ state: world({ account_of: ME }) });
		await settings(page);
		await press(page, "Accesso", "[data-settings-pages] button");
		await has(page, "luca@example.com");
		await press(page, "Crea codici");
		await page.waitForSelector(`[data-inline] ${six}`);
		await page.type(`[data-inline] ${six}`, "123456");
		await has(page, "AB2C-DE3F-GH4J");
		// Nothing is said of it until a press tries to lead away.
		const why = "Premi Li ho salvati per continuare.";
		expect(await text(page)).not.toContain(why);
		await press(page, "Torna a Vera");
		await has(page, why);
		await press(page, "Dispositivi", "[data-settings-pages] button");
		await page.goBack();
		await page.goBack();
		await page.keyboard.press("Escape");
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(await text(page)).toContain("AB2C-DE3F-GH4J");
		// The app closed and opened again.
		await page.reload({ waitUntil: "networkidle0" });
		await has(page, "non hai confermato di aver salvato i codici");
		await press(page, "Crea codici");
		await page.waitForSelector(`[data-inline] ${six}`);
		await page.type(`[data-inline] ${six}`, "123456");
		await has(page, "AB2C-DE3F-GH4J");
		await press(page, "Li ho salvati", "[data-inline] button");
		await page.waitForFunction(() => !document.body.innerText.includes("non hai confermato"));
		expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Crea codici");
		await press(page, "Torna a Vera");
		await title(page, "Vera");
		await page.done();
	}, 60_000);

	test("an agent that waits for a yes is seen from settings, and one press goes to it", async () => {
		for (const width of [390, 1280]) {
			const page = await open({ state: atWork([]) }, { width });
			await settings(page);
			await press(page, "Ada aspetta te", "[data-settings-pages] button, main section button");
			await title(page, "Visita al cantiere");
			await page.done();
		}
	}, 60_000);

	test("codes being made are not left behind by closing", async () => {
		const page = await open({ state: world({ account_of: ME }), silent: ["make_codes"] });
		await settings(page);
		await press(page, "Accesso", "[data-settings-pages] button");
		await has(page, "luca@example.com");
		await press(page, "Crea codici");
		await page.waitForSelector(`[data-inline] ${six}`);
		await page.type(`[data-inline] ${six}`, "123456");
		await page.keyboard.press("Escape");
		await page.mouse.click(5, 5);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(await page.$("[data-inline]")).not.toBeNull();
		await page.done();
	}, 30_000);

	test("an invitation that could not be read is read when the server answers again", async () => {
		const page = await open({
			state: {
				access: { is: "signed_out", note: null, invited: true },
				entrance: { ...mailed, numbers_sent_to: null },
				invitation: { email: "giulia@example.com", team: "Studio Nord", by: "Luca Ferri" },
			},
			fails: { invitation: "offline" },
		});
		await has(page, "Il server non risponde");
		await page.evaluate(() => {
			delete (window as unknown as { __seed: { fails: Record<string, string> } }).__seed.fails.invitation;
		});
		await has(page, "Studio Nord");
		expect(await page.$("main [data-tone]")).toBeNull();
		await page.done();
	}, 30_000);
});

describe("the numbers and the yes", () => {
	const mailed = { mail: true, outside: "Google", finger: null, numbers_sent_to: "luca@example.com" };

	test("who the day's limit keeps from the numbers can still use a code", async () => {
		const page = await open({
			state: { ...out, entrance: { ...mailed, numbers_sent_to: null } },
			fails: { ask_numbers: "later" },
		});
		await page.type("input[type=email]", "luca@example.com");
		await press(page, "Continua");
		await has(page, "domani");
		await press(page, "Non hai più la mail? Usa un codice");
		await title(page, "Continua nel browser");
		expect(await calls(page, "come_back")).toHaveLength(1);
		await page.done();
	}, 30_000);

	test("sent again is said only when it was", async () => {
		const page = await open({ state: { ...out, entrance: mailed }, fails: { ask_numbers: "mail_failed" } });
		await page.evaluate(() => {
			new MutationObserver(() => {
				if (document.body.textContent?.includes("Mandata di nuovo.")) {
					(window as unknown as { claimed: boolean }).claimed = true;
				}
			}).observe(document.body, { subtree: true, childList: true, characterData: true });
		});
		await press(page, "Non è arrivata? Rimandala");
		await has(page, "La mail non è partita");
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(await page.evaluate(() => (window as unknown as { claimed?: boolean }).claimed)).toBeUndefined();
		await page.done();
	}, 30_000);

	test("the yes among the devices asks what the question asks", async () => {
		const phone = {
			id: "d2",
			name: "iPhone",
			kind: "phone",
			system: "iphone",
			same_network: false,
			used_at: 0,
			made_at: 0,
			current: false,
			held_until: Date.UTC(2027, 0, 9),
		};
		const here = { ...phone, id: "d1", name: "Studio", kind: "desktop", current: true, held_until: null };
		const page = await open({ state: world({ account_of: ME, devices: [here, phone] }) });
		await devices(page);
		await press(page, "Apri password e account a iPhone");
		await has(page, "È il tuo nuovo telefono?");
		await has(page, "È entrato da una rete diversa");
		expect(await calls(page, "admit_device")).toEqual([]);
		await press(page, "Sì, è mio", "[data-inline] button");
		await page.waitForFunction(() => !document.querySelector("[data-inline]"));
		expect(await calls(page, "admit_device")).toEqual([{ device: "d2" }]);
		await page.done();
	}, 30_000);
});

describe("signing the others out", () => {
	test("is there with one other device too, whose return it also takes back", async () => {
		const device = { kind: "desktop", used_at: 0, made_at: 0, held_until: null };
		const page = await open({
			state: world({
				account_of: ME,
				devices: [
					{ ...device, id: "d1", name: "Studio", current: true },
					{ ...device, id: "d2", name: "iPhone", kind: "phone", current: false },
				],
			}),
		});
		await devices(page);
		await press(page, "Scollega tutti gli altri");
		await page.waitForSelector("[data-inline]");
		await page.done();
	}, 30_000);
});
