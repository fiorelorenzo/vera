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
	await press(page, "Impostazioni", "[role=menu] button");
	await page.waitForSelector("[data-settings-pages]");
};
const devices = async (page: Page) => {
	await settings(page);
	await press(page, "Dispositivi", "[data-settings-pages] button");
	await has(page, "iPhone");
};

describe("the way in", () => {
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
		await title(page, "Vera");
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
		await has(page, "La copia delle conversazioni è stata cancellata");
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
		await has(page, "iPhone");
		await press(page, "Accesso", "[data-settings-pages] button");
		await has(page, "Gestisci nel browser");
		await press(page, "Dispositivi", "[data-settings-pages] button");
		await page.type("input[type=search]", "passkey");
		expect(await page.$$eval("[data-settings-pages] li", (all) => all.map((e) => e.textContent))).toEqual(["Accesso"]);
		await page.type("input[type=search]", " nothing");
		await has(page, "Nessuna pagina parla di questo");
		await press(page, "Indietro");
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
		await press(page, "Rimuovilo", "dialog[open] button");
		await has(page, "Portatile");
		await press(page, "Tienilo", "dialog[open] button");
		await page.waitForFunction(() => !document.querySelector("dialog[open]"));
		expect(await calls(page, "sign_out_device")).toEqual([{ device: "d2" }]);
		expect(await calls(page, "remove_computer")).toEqual([{ computer: "k1" }]);
		expect(await text(page)).not.toContain("iPhone");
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
		await title(page, "Vera");
		await has(page, "Accedi dal browser");
		expect(await calls(page, "sign_out")).toHaveLength(1);
		await page.done();
	}, 30_000);

	test("offline, this device can still be left", async () => {
		const page = await open({ state: world(), fails: { devices: "offline" } });
		await settings(page);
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
});
