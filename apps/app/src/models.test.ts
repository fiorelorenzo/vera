// @vitest-environment node
// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* The page of models and accounts: what it does, and every state of it in both languages and themes, on a phone and a
   desktop. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import axe from "axe-core";
import type { ElementHandle, Page } from "puppeteer-core";
import { describe, expect, test } from "vitest";
import {
	ADA,
	announced,
	atWork,
	beside,
	calls,
	did,
	ELIA,
	has,
	misfits,
	NOW,
	open,
	openTalk,
	press,
	type Seeded,
	type Shown,
	scheme,
	serveApp,
	settle,
	text,
	tooSmall,
	violations,
} from "../test/harness";
import { ACCOUNTS, models, OFFERED, PAGE, PROFILES, PROVIDERS, SIGN_INS, signing, TEAM, USAGE } from "../test/models";

serveApp();

type Lang = "it" | "en";

async function settings(page: Page, lang: Lang = "it") {
	await press(page, lang === "it" ? "Il tuo menu" : "Your menu");
	await page.click("[role=menu] button:last-child");
	await page.waitForSelector("[data-settings-pages]");
	await press(page, lang === "it" ? "Modelli" : "Models", "[data-settings-pages] button");
}

async function onModels(seed: Seeded = { state: models() }, shown: Shown = {}) {
	const page = await open(seed, shown);
	await settings(page, shown.lang);
	await page.waitForSelector("#accounts");
	return page;
}

/** Presses the button that holds these words, which a tile has beside its letter. */
async function holding(page: Page, words: string) {
	const button = await page.waitForFunction(
		(words) =>
			[...document.querySelectorAll<HTMLButtonElement>("main button")].find(
				// The chains of the choice name models of the same providers: they are not what is meant.
				(b) =>
					b.textContent?.includes(words) && b.offsetParent !== null && !b.closest("article, [aria-labelledby=choices]"),
			),
		{},
		words,
	);
	// What was waited for is a button.
	const element = button.asElement() as ElementHandle<Element>;
	await element.click();
}

/** Presses one of the three profiles. */
const profile = async (page: Page, words: string) => {
	const found = await page.waitForFunction(
		(words) =>
			[...document.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].find(
				(b) => b.querySelector("b")?.textContent === words,
			),
		{},
		words,
	);
	await (found.asElement() as ElementHandle<Element>).click();
};

/** Opens a fold by the words in its head. */
async function unfold(page: Page, title: string) {
	const head = await page.waitForFunction(
		(title) =>
			[...document.querySelectorAll<HTMLButtonElement>("main button[aria-expanded]")].find(
				(b) => b.querySelector("b")?.textContent === title,
			),
		{},
		title,
	);
	const element = head.asElement() as ElementHandle<HTMLButtonElement>;
	if ((await element.evaluate((b) => b.ariaExpanded)) === "false") await element.click();
}

/** Opens one account's row and presses what it holds. */
async function onAccount(page: Page, id: string, name: string) {
	const row = `article[data-account="${id}"]`;
	const head = await page.waitForSelector(`${row} button[aria-expanded]`);
	// By the keys: a sign-in drawing itself above moves the rows, and a pointer would land beside what it aims at.
	if ((await head?.evaluate((b) => b.ariaExpanded)) === "false") {
		await head?.focus();
		await page.keyboard.press("Enter");
	}
	const button = await page.waitForFunction(
		(row, name) =>
			[...document.querySelectorAll<HTMLButtonElement>(`${row} button`)].find(
				(b) => b.textContent?.trim() === name && b.offsetParent !== null,
			),
		{},
		row,
		name,
	);
	await (button.asElement() as ElementHandle<HTMLButtonElement>).focus();
	await page.keyboard.press("Enter");
}

/** What is asked in a row just now. */
const asked = async (page: Page) => {
	await page.waitForSelector("[data-inline]");
	return page.$eval("[data-inline]", (e) => (e as HTMLElement).innerText);
};

/** The id of the one sign-in the page shows, once it started one. */
const begun = async (page: Page) => {
	await page.waitForSelector("[data-status=working] h4");
	return page.$eval("[data-status] h4", (e) => e.id.replace("sign-in-", ""));
};

/** What the core shows of a page that comes back to this device. */
const HEARD = SIGN_INS.browser.sign_in;

describe("connecting", () => {
	test("offers every provider the server lists, subscriptions apart, and says why one cannot be connected", async () => {
		const page = await onModels();
		await holding(page, "fornitore");
		await has(page, "Amazon Bedrock");
		const groups = await page.$$eval("main section[aria-label]", (all) =>
			all.map((s) => [s.getAttribute("aria-label"), s.textContent]),
		);
		expect(groups.map(([label]) => label)).toEqual(["Abbonamenti", "A consumo"]);
		expect(groups[0]?.[1]).toContain("ChatGPT Plus/Pro");
		expect(groups[1]?.[1]).toContain("DeepSeek");
		expect(groups[1]?.[1]).toContain("Vuole le credenziali cloud di una macchina");
		expect(groups[1]?.[1]).toContain("un server condiviso non lo raggiunge");
		expect(groups[1]?.[1]).toContain("Spento dall'amministratore");
		// Nothing to press where nothing can be connected.
		const pressable = await page.$$eval("main section[aria-label] button", (all) => all.map((b) => b.textContent));
		expect(pressable.join()).not.toMatch(/Bedrock|Ollama|OpenRouter/);
		await page.type("section[aria-labelledby=connect] input[type=search]", "deep");
		await page.waitForFunction(() => document.querySelectorAll("main section[aria-label] li").length === 1);
		await page.type("section[aria-labelledby=connect] input[type=search]", "zzz");
		await has(page, "Nessun fornitore con questo nome");
		await page.done();
	}, 60_000);

	test("types a key hidden, gives it once and does not keep it", async () => {
		const page = await onModels();
		await holding(page, "hiave API");
		await holding(page, "DeepSeek");
		await page.waitForSelector("[data-status=working]");
		expect(await calls(page, "start_model_sign_in")).toEqual([{ way: "deepseek", replaces: null, acceptRisk: false }]);
		await page.evaluate((s) => window.core.signIns([s]), SIGN_INS.key);
		const field = await page.waitForSelector("input[type=password]");
		await field?.type("sk-invented-0001");
		await press(page, "Conferma");
		await page.waitForFunction(() => window.core.calls.some(([name]) => name === "tell_model_sign_in"));
		expect(await calls(page, "tell_model_sign_in")).toEqual([{ id: "g1", typed: { answer: "sk-invented-0001" } }]);
		expect(await page.$eval("input[type=password]", (e) => (e as HTMLInputElement).value)).toBe("");
		expect(await text(page)).not.toContain("sk-invented");
		await page.done();
	}, 60_000);

	test("opens the provider's page by itself at the press, once, and offers to open it again", async () => {
		const page = await onModels({ state: models({ accounts: [] }) });
		await holding(page, "ChatGPT");
		const id = await begun(page);
		expect(await calls(page, "start_model_sign_in")).toEqual([
			{ way: "openai-codex", replaces: null, acceptRisk: false },
		]);
		const show = signing({ ...HEARD, id, way: "openai-codex", provider: "openai-codex" }, { listening: true });
		await page.evaluate((s) => window.core.signIns([s]), show);
		await has(page, "Continua nel browser");
		await page.waitForFunction(() => window.core.calls.some(([name]) => name === "open_link"));
		// Heard here, it comes back by itself: there is nothing to paste and nothing to press.
		expect(await page.$("[data-status] input")).toBeNull();
		await page.evaluate((s) => window.core.signIns([s]), { ...show, sign_in: { ...show.sign_in, version: 2 } });
		await settle(page);
		expect(await calls(page, "open_link")).toEqual([{ address: PAGE }]);
		await press(page, "Apri di nuovo il browser");
		expect(await calls(page, "open_link")).toEqual([{ address: PAGE }, { address: PAGE }]);
		await page.done();
	}, 60_000);

	test("takes a code by itself where the browser cannot answer, after one yes to what it needs", async () => {
		const page = await onModels({ state: models({ accounts: [] }) });
		await holding(page, "ChatGPT");
		const id = await begun(page);
		const deaf = signing({ ...HEARD, id, way: "openai-codex", provider: "openai-codex" });
		await page.evaluate((s) => window.core.signIns([s]), deaf);
		expect(await asked(page)).toContain("si entra con un codice");
		expect(await asked(page)).toContain("Sicurezza e accesso");
		await settle(page);
		await press(page, "Apri le impostazioni di ChatGPT");
		// The page that could not answer was never opened.
		expect(await calls(page, "open_link")).toEqual([{ address: "https://chatgpt.com/settings/security" }]);
		await press(page, "Continua", "[data-inline] button");
		await page.waitForFunction(() => !document.querySelector("[data-inline]"));
		expect((await calls(page, "start_model_sign_in")).at(-1)).toEqual({
			way: "openai-codex-device",
			replaces: null,
			acceptRisk: false,
		});
		await page.done();
	}, 60_000);

	test("leaves nothing going after a no to what has to be done first", async () => {
		const page = await onModels({ state: models({ accounts: [] }) });
		await holding(page, "ChatGPT");
		const id = await begun(page);
		const deaf = signing({ ...HEARD, id, way: "openai-codex", provider: "openai-codex" });
		await page.evaluate((s) => window.core.signIns([s]), deaf);
		await page.waitForSelector("[data-inline]");
		// Pressed while the page still moves, a press lands beside what it aims at.
		await settle(page);
		await press(page, "Annulla", "[data-inline] button");
		await page.waitForFunction(() => !document.querySelector("[data-status]"));
		expect(await calls(page, "cancel_model_sign_in")).toEqual([{ id }]);
		expect(await calls(page, "start_model_sign_in")).toHaveLength(1);
		await page.done();
	}, 60_000);

	test("asks a yes to the provider's warning before it starts", async () => {
		const page = await onModels();
		await holding(page, "fornitore");
		await holding(page, "Qwen Portal");
		expect(await asked(page)).toContain("Qwen may close an account");
		await press(page, "Accetto");
		await page.waitForSelector("[data-status=working]");
		expect(await calls(page, "start_model_sign_in")).toEqual([
			{ way: "qwen-portal", replaces: null, acceptRisk: false },
			{ way: "qwen-portal", replaces: null, acceptRisk: true },
		]);
		await page.done();
	}, 60_000);

	test("opens no page of one it did not start, takes the address pasted where it hears nothing, and cancels", async () => {
		const page = await onModels({ state: models({ signIns: [SIGN_INS["browser-not-listening"]] }) });
		await has(page, "copia il suo indirizzo");
		expect(await calls(page, "open_link")).toEqual([]);
		await page.type("[data-status] input", "http://localhost:54545/callback?code=c&state=s1");
		await press(page, "Conferma");
		await page.waitForFunction(() => window.core.calls.some(([name]) => name === "tell_model_sign_in"));
		expect(await calls(page, "tell_model_sign_in")).toEqual([
			{ id: "g1", typed: { paste: "http://localhost:54545/callback?code=c&state=s1" } },
		]);
		await press(page, "Annulla il collegamento");
		await page.waitForFunction(() => !document.querySelector("[data-status]"));
		expect(await calls(page, "cancel_model_sign_in")).toEqual([{ id: "g1" }]);
		await page.done();
	}, 60_000);

	test("shows a code large with one button, which copies it and opens the browser", async () => {
		const page = await onModels({ state: models({ accounts: [] }) });
		await holding(page, "Copilot");
		const id = await begun(page);
		const show = { url: "https://example.com/device", instructions: null, code: "VERA-0042", returns_to: null };
		await page.evaluate((s) => window.core.signIns([s]), signing({ id, provider: "github-copilot", show }));
		await has(page, "VERA-0042");
		await settle(page);
		// The code is read first: nothing covers it, and nothing says to go on where nothing was opened.
		expect(await calls(page, "open_link")).toEqual([]);
		expect(await text(page)).not.toMatch(/Continua nel browser|Apri di nuovo/);
		await press(page, "Copia il codice e apri il browser");
		await has(page, "Continua nel browser");
		expect(await calls(page, "open_link")).toEqual([{ address: show.url }]);
		await page.done();
	}, 60_000);

	test("says what to bring back before it covers the app with the page for a key", async () => {
		const page = await onModels();
		await holding(page, "Chiave API");
		await holding(page, "DeepSeek");
		const id = await begun(page);
		const show = { url: "https://example.com/keys", instructions: null, code: null, returns_to: null };
		const key = signing({ ...SIGN_INS.key.sign_in, id, show });
		await page.evaluate((s) => window.core.signIns([s]), key);
		await has(page, "Copia la chiave dalla pagina nel browser");
		await settle(page);
		expect(await calls(page, "open_link")).toEqual([]);
		expect(await page.$("[data-status] input")).toBeNull();
		await press(page, "Apri il browser");
		await page.waitForSelector("[data-status] input[type=password]");
		expect(await calls(page, "open_link")).toEqual([{ address: show.url }]);
		await page.done();
	}, 60_000);

	test("keeps a place to paste when the system does not open the browser", async () => {
		const page = await onModels({ state: models(), fails: { open_link: "browser" } });
		await holding(page, "Chiave API");
		await holding(page, "DeepSeek");
		const id = await begun(page);
		const show = { url: "https://example.com/keys", instructions: null, code: null, returns_to: null };
		await page.evaluate((s) => window.core.signIns([s]), signing({ ...SIGN_INS.key.sign_in, id, show }));
		await has(page, "Copia la chiave dalla pagina nel browser");
		await settle(page);
		await press(page, "Apri il browser");
		// The person copies the address and opens it themselves, and brings the key back here.
		await page.waitForSelector("[data-status] input[type=password]");
		expect(await page.$('[data-status] button[aria-label="Copia l\'indirizzo della pagina"]')).not.toBeNull();
		await page.done();
	}, 60_000);

	test("says before it happens that signing in again replaces an account the provider gives no mail for", async () => {
		const nameless = { ...ACCOUNTS[0], id: "a9", who: "7f3c2a10", state: "expired", why: "invalid_grant" };
		const page = await onModels({ state: models({ accounts: [nameless] }) });
		await press(page, "Accedi di nuovo");
		const id = await begun(page);
		const heard = signing({ ...HEARD, id, replaces: "a9" }, { listening: true });
		await page.evaluate((s) => window.core.signIns([s]), heard);
		await has(page, "Entrando sostituisci l'account Claude di prima con quello che usi adesso.");
		await settle(page);
		// Not covered by a page that would have opened by itself.
		expect(await calls(page, "open_link")).toEqual([]);
		await press(page, "Apri il browser");
		expect(await calls(page, "open_link")).toEqual([{ address: PAGE }]);
		await page.done();
	}, 60_000);

	test("says the same of a new sign-in that takes the place of a nameless one", async () => {
		const nameless = { ...ACCOUNTS[0], id: "a9", who: null };
		const page = await onModels({ state: models({ accounts: [nameless] }) });
		await onAccount(page, "a9", "Aggiungi un altro account");
		const id = await begun(page);
		await page.evaluate((s) => window.core.signIns([s]), signing({ ...HEARD, id }, { listening: true }));
		await has(page, "Entrando sostituisci l'account Claude di prima");
		expect(await calls(page, "open_link")).toEqual([]);
		await page.done();
	}, 60_000);

	test("keeps the place to paste when the way back stops being heard", async () => {
		const page = await onModels({ state: models({ accounts: [] }) });
		await holding(page, "ChatGPT");
		const id = await begun(page);
		const heard = signing({ ...HEARD, id, way: "openai-codex", provider: "openai-codex" }, { listening: true });
		await page.evaluate((s) => window.core.signIns([s]), heard);
		await has(page, "Continua nel browser");
		// The browser came back and the server was not reached.
		await page.evaluate((s) => window.core.signIns([s]), { ...heard, listening: false });
		await page.waitForSelector("[data-status] input");
		await has(page, "copia il suo indirizzo");
		expect(await page.$("dialog[open]")).toBeNull();
		await page.done();
	}, 60_000);

	test("opens by itself only a page that comes encrypted", async () => {
		const page = await onModels({ state: models({ accounts: [] }) });
		await holding(page, "Copilot");
		const id = await begun(page);
		const show = { url: "http://127.0.0.1:8080/authorize", instructions: null, code: null, returns_to: null };
		await page.evaluate((s) => window.core.signIns([s]), signing({ id, provider: "github-copilot", show }));
		await page.waitForFunction(() => document.body.innerText.includes("Apri il browser"));
		await settle(page);
		expect(await calls(page, "open_link")).toEqual([]);
		await press(page, "Apri il browser");
		expect(await calls(page, "open_link")).toEqual([{ address: show.url }]);
		await page.done();
	}, 60_000);

	test("names the account to sign in with again, and where to leave the other one", async () => {
		const page = await onModels({ state: models({ signIns: [SIGN_INS["other-account"]] }) });
		await has(page, "Esci da Claude nel browser e riprova con luca@example.com.");
		await page.done();
	}, 60_000);

	test("says connected only once the list holds the account", async () => {
		const page = await onModels();
		await page.evaluate((s) => window.core.signIns([s]), signing({ status: "connected", account: "a9" }));
		await page.waitForSelector("[data-status=connected]");
		await settle(page);
		expect(await text(page)).not.toContain("Collegato.");
		await page.evaluate(() => {
			const state = window.core.state as unknown as { accounts: { id: string }[] };
			state.accounts = [...state.accounts, { ...(state.accounts[0] as object), id: "a9" }];
			window.dispatchEvent(new Event("focus"));
		});
		await has(page, "Collegato.");
		await page.done();
	}, 60_000);

	test("shows the other kinds of account before a page that takes only one kind, and folds them after", async () => {
		const page = await onModels({ state: models({ signIns: [SIGN_INS.kiro] }) });
		await has(page, "Entro con GitHub");
		expect(await text(page)).not.toContain("Non riesci?");
		await press(page, "Copia il codice e apri il browser");
		await has(page, "Non riesci?");
		expect(await text(page)).not.toContain("GitHub");
		await press(page, "Non riesci?");
		await press(page, "Entro con GitHub");
		expect(await calls(page, "start_model_sign_in")).toEqual([
			{ way: "kiro-github", replaces: null, acceptRisk: false },
		]);
		await page.done();
	}, 60_000);

	test("asks where the account is by name, the person's own place first, and answers with omp's number", async () => {
		const page = await onModels();
		await page.emulateTimezone("Asia/Shanghai");
		await page.evaluate((s) => window.core.signIns([s]), SIGN_INS.region);
		await has(page, "Dove hai l'account?");
		const offered = await page.$$eval("[data-status] header ~ div p + div button", (all) =>
			all.map((b) => b.textContent),
		);
		// The address of one's own is not offered: the server refuses it.
		expect(offered).toEqual(["Cina", "Internazionale"]);
		await press(page, "Cina");
		await page.waitForFunction(() => window.core.calls.some(([name]) => name === "tell_model_sign_in"));
		expect(await calls(page, "tell_model_sign_in")).toEqual([{ id: "g1", typed: { answer: "2" } }]);
		await page.done();
	}, 60_000);

	test("says when it ends, how, and starts again where it can", async () => {
		const page = await onModels();
		for (const [end, said] of [
			["interrupted", "Il collegamento si è interrotto sul server."],
			["expired", "Il tempo è scaduto: un collegamento dura 10 minuti."],
			["refused", "Il fornitore ha rifiutato il collegamento."],
		] as const) {
			await page.evaluate((s) => window.core.signIns([s]), SIGN_INS[end]);
			await announced(page, `Claude: ${said}`);
		}
		expect(await text(page)).toContain("400 access_denied");
		await press(page, "Riprova", "[data-status] button");
		await page.waitForFunction(() => window.core.calls.some(([name]) => name === "start_model_sign_in"));
		expect(await calls(page, "start_model_sign_in")).toEqual([{ way: "anthropic", replaces: null, acceptRisk: false }]);
		// Connected, the account is read again.
		const before = (await calls(page, "model_accounts")).length;
		await page.evaluate((s) => window.core.signIns([s]), signing({ status: "connected", account: "a1" }));
		await has(page, "Collegato.");
		await page.waitForFunction(
			(before) => window.core.calls.filter(([name]) => name === "model_accounts").length > before,
			{},
			before,
		);
		await page.done();
	}, 60_000);

	test("says that it is starting while the provider is slow, and starts once", async () => {
		const page = await onModels({ state: models({ accounts: [] }), slow: { start_model_sign_in: 1500 } });
		await holding(page, "Copilot");
		// A second press, where the row has not given its place to the sign-in yet, starts nothing.
		await page.evaluate(() =>
			[...document.querySelectorAll<HTMLButtonElement>("main button")]
				.find((b) => b.textContent === "Copilot")
				?.click(),
		);
		await has(page, "il fornitore può metterci qualche secondo");
		await page.waitForSelector("[data-status=working]");
		await page.waitForFunction(() => !document.body.innerText.includes("qualche secondo"));
		expect(await calls(page, "start_model_sign_in")).toHaveLength(1);
		await page.done();
	}, 60_000);

	test("says why there is nothing to connect on a server without accounts", async () => {
		const page = await open({ state: models(), fails: { model_providers: "no_accounts" } });
		await settings(page);
		await has(page, "Questo server non riesce a collegare account");
		await page.done();
	}, 60_000);
});

test("goes from a notice to where its account is, and for a team to the yes itself, and back", async () => {
	const notices = [
		did("m2", { did: "notice", notice: { notice: "no_account" } }),
		did("m2", { did: "notice", notice: { notice: "ask_plan", space: TEAM.id } }),
	];
	const spaces = [{ id: "s1", kind: "personal", name: "Luca", role: "owner" }, TEAM];
	const held = { spaces, providers: PROVIDERS, accounts: ACCOUNTS, usage: USAGE };
	// Read late, as from a server: the skeleton stays a moment after what it stood for has arrived.
	const page = await open({ state: atWork(notices, beside(), held), slow: { model_accounts: 400 } });
	await openTalk(page, "Catalogo di primavera");
	const link = async (notice: string) => (await page.waitForSelector(`[data-notice=${notice}] a`))?.click();
	await link("no_account");
	await page.waitForSelector("#accounts");
	// Back is the conversation, not a list of settings that was never seen.
	await page.goBack();
	await link("ask_plan");
	await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "switch");
	await page.keyboard.press("Space");
	await page.waitForFunction(() => window.core.calls.some(([name]) => name === "set_team_plan"));
	expect(await calls(page, "set_team_plan")).toEqual([{ space: TEAM.id, yes: true }]);
	await page.goBack();
	await page.waitForSelector("[data-notice=ask_plan]");
	await page.done();
}, 60_000);

describe("accounts", () => {
	test("shows no team's yes until the yeses are read", async () => {
		const page = await onModels({ state: models({ plans: ["s2"] }), fails: { team_plans: "failed" } });
		await page.waitForSelector("article");
		await unfold(page, "Scegli per ogni lavoro");
		expect(await page.$("[data-team]")).toBeNull();
		await page.done();
	}, 60_000);

	test("without the account service, what is connected can still be removed and a team's yes taken back", async () => {
		const page = await onModels({ state: models({ plans: ["s2"] }), fails: { model_providers: "failed" } });
		await onAccount(page, "a1", "Scollega");
		await unfold(page, "Altro");
		await page.click("[data-team] input");
		await page.waitForFunction(() => window.core.calls.some(([name]) => name === "set_team_plan"));
		expect(await calls(page, "set_team_plan")).toEqual([{ space: "s2", yes: false }]);
		expect(await page.$("#connect")).toBeNull();
		await page.done();
	}, 60_000);

	test("shows which works, what is left, and what each plan is called", async () => {
		const page = await onModels();
		await has(page, "42%");
		const shown = await text(page);
		expect(shown).toContain("5 ore");
		expect(shown).toContain("7 giorni (Opus)");
		expect(shown).toContain("Max, luca@example.com");
		expect(shown).toContain("Accesso scaduto");
		expect(shown).toContain("Limite raggiunto");
		expect(shown).toContain("Spento dall'amministratore");
		expect(shown).toContain("Consumo non disponibile");
		// One that cannot be used is not asked what is left.
		const asked = (await calls(page, "model_usage")).map((c) => c.id);
		expect(new Set(asked)).toEqual(new Set(["a1", "a2", "a4", "a6"]));
		await page.done();
	}, 60_000);

	test("signs in again in place of an expired one, and removing says what stops", async () => {
		const page = await onModels({ state: models({ plans: ["s2"] }) });
		await press(page, "Accedi di nuovo");
		await page.waitForSelector('article[data-account="a3"] [data-status]');
		expect(await calls(page, "start_model_sign_in")).toEqual([
			{ way: "openai-codex", replaces: "a3", acceptRisk: false },
		]);
		await onAccount(page, "a1", "Scollega");
		expect(await asked(page)).toContain("usano il tuo altro account di Claude");
		expect(await asked(page)).toContain("Studio Nord");
		// The focus starts on the no, and Escape says no without leaving the page.
		expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Annulla");
		await page.keyboard.press("Escape");
		await page.waitForFunction(() => !document.querySelector("[data-inline]"));
		await onAccount(page, "a1", "Scollega");
		await press(page, "Annulla", "[data-inline] button");
		await onAccount(page, "a3", "Scollega");
		expect(await asked(page)).toContain("si fermano finché non colleghi di nuovo ChatGPT");
		await press(page, "Scollega", "[data-inline] button");
		await page.waitForFunction(() => !document.querySelector('[data-account="a3"]'));
		expect(await calls(page, "remove_model_account")).toEqual([{ id: "a3" }]);
		await page.done();
	}, 60_000);

	test("connects a second account of a provider from its row, and the focus comes back after a no", async () => {
		const page = await onModels();
		await onAccount(page, "a1", "Rinomina");
		await press(page, "Annulla", "[data-inline] button");
		await page.waitForFunction(() => document.activeElement?.textContent === "Rinomina");
		await onAccount(page, "a1", "Aggiungi un altro account");
		await page.waitForSelector("[data-status=working]");
		expect(await calls(page, "start_model_sign_in")).toEqual([{ way: "anthropic", replaces: null, acceptRisk: false }]);
		await page.done();
	}, 60_000);

	test("gives an account a name and takes it away", async () => {
		const page = await onModels();
		await onAccount(page, "a2", "Rinomina");
		await page.$eval("[data-inline] input", (e) => (e as HTMLInputElement).select());
		await page.keyboard.type("  Casa  ");
		await press(page, "Salva");
		await has(page, "Casa");
		await onAccount(page, "a2", "Rinomina");
		await page.$eval("[data-inline] input", (e) => (e as HTMLInputElement).select());
		await page.keyboard.press("Backspace");
		await press(page, "Salva");
		await page.waitForFunction(() => !document.body.innerText.includes("Casa"));
		expect(await calls(page, "name_model_account")).toEqual([
			{ id: "a2", label: "Casa" },
			{ id: "a2", label: null },
		]);
		await page.done();
	}, 60_000);

	test("gives and takes back the yes for a team, and puts it back when the server refuses", async () => {
		const page = await onModels();
		await unfold(page, "Altro");
		const box = "[data-team] input";
		const on = () => page.$eval(box, (e) => (e as HTMLInputElement).checked);
		await page.click(box);
		await page.waitForFunction(() => window.core.calls.some(([name]) => name === "set_team_plan"));
		await page.click(box);
		await page.waitForFunction(() => window.core.calls.filter(([name]) => name === "set_team_plan").length === 2);
		expect(await calls(page, "set_team_plan")).toEqual([
			{ space: "s2", yes: true },
			{ space: "s2", yes: false },
		]);
		await page.evaluate(() => {
			window.__seed.fails = { set_team_plan: "offline" };
		});
		await page.click(box);
		await has(page, "Il server non risponde");
		await page.waitForFunction(() => !(document.querySelector("[data-team] input") as HTMLInputElement).checked);
		expect(await on()).toBe(false);
		await page.done();
	}, 60_000);
});

/** The person's agents, so that one of them can have a choice of its own. */
const withAgents = (more: object = {}) => models({ team: { agents: [ELIA, ADA], computers: [] }, ...more });

/** What each kind of work shows, place by place: its model, and the reserves where it is open. */
const chains = (page: Page) =>
	page.$$eval("[data-kind]", (all) =>
		all.map((kind) => [...kind.querySelectorAll("[data-place] .unseen")].map((place) => place.textContent)),
	);

const EACH = "Scegli per ogni lavoro";

/** Picks one of the models offered for the open kind, by all of these words. */
async function choose(page: Page, ...words: string[]) {
	const card = await page.waitForFunction(
		(words) =>
			[...document.querySelectorAll<HTMLElement>("[data-kind] fieldset label")].find((l) =>
				words.every((w) => l.textContent?.includes(w)),
			),
		{},
		words,
	);
	await (card.asElement() as ElementHandle<Element>).click();
}

describe("the choice of models", () => {
	test("shows what the balanced profile chose for each kind of work, and saves another profile", async () => {
		const page = await onModels();
		await unfold(page, EACH);
		await page.waitForSelector("[data-kind]");
		expect((await chains(page)).map((chain) => chain[0])).toEqual([
			"Conversazione, principale: Claude Sonnet 5.6, luca@example.com",
			"Lavori complessi, principale: Claude Opus 5.6, luca@example.com",
			"Lavori semplici, principale: Claude Haiku 5.5, luca@example.com",
			"Revisore, principale: GPT-6.2 Sol",
			"Controllo dei permessi, principale: Claude Haiku 5.5, luca@example.com",
		]);
		const pressed = () =>
			page.$$eval("button[aria-pressed=true]", (all) => all.map((b) => b.querySelector("b")?.textContent));
		expect(await pressed()).toEqual(["Equilibrato"]);
		await profile(page, "Veloce");
		await page.waitForFunction(() => window.core.calls.some(([name]) => name === "set_model_choice"));
		expect(await calls(page, "set_model_choice")).toEqual([{ agent: null, choice: { profile: "fast", chains: {} } }]);
		await announced(page, "Salvato");
		expect(await pressed()).toEqual(["Veloce"]);
		await page.done();
	}, 60_000);

	test("changes the model of a kind of work and its reserves in the page, and no profile is the one shown then", async () => {
		const page = await onModels();
		await unfold(page, EACH);
		await unfold(page, "Lavori complessi");
		await choose(page, "Claude Sonnet 5.6", "Studio");
		const first = { account: "a2", model: "claude-sonnet-5-6" };
		await page.waitForFunction(() => window.core.calls.some(([name]) => name === "set_model_choice"));
		expect((await calls(page, "set_model_choice"))[0]).toMatchObject({
			agent: null,
			choice: { profile: "balanced", chains: { complex: expect.arrayContaining([first]) } },
		});
		expect(await page.$("button[aria-pressed=true]")).toBeNull();
		await has(page, "Ora: le tue scelte");
		// A reserve added, used sooner, and taken away.
		const before = (await chains(page))[1] as string[];
		await press(page, "Aggiungi una riserva");
		await holding(page, "DeepSeek V4 Pro");
		await page.waitForSelector('[aria-label="Rimuovi: DeepSeek V4 Pro"]');
		const added = (await chains(page))[1] as string[];
		expect(added).toHaveLength(before.length + 1);
		await press(page, "Usa prima: DeepSeek V4 Pro");
		await page.waitForFunction(
			(was) =>
				[...document.querySelectorAll("[data-kind=complex] [data-place] .unseen")]
					.map((place) => place.textContent)
					.findIndex((place) => place?.includes("DeepSeek")) < was,
			{},
			added.length - 1,
		);
		await press(page, "Rimuovi: DeepSeek V4 Pro");
		await page.waitForFunction(() => !document.querySelector('[aria-label="Rimuovi: DeepSeek V4 Pro"]'));
		expect((await chains(page))[1]).toEqual(before);
		await page.done();
	}, 60_000);

	test("gives an agent a choice of its own, and takes it back", async () => {
		const page = await onModels({ state: withAgents() });
		await press(page, "Ada", "[data-setting=speed] label");
		await page.waitForFunction(() => window.core.calls.some(([name, a]) => name === "model_choices" && a.agent));
		const back = "Come per tutti gli agenti";
		expect(await text(page)).not.toContain(back);
		await profile(page, "Migliore");
		await has(page, back);
		expect(await calls(page, "set_model_choice")).toEqual([{ agent: "a2", choice: { profile: "best", chains: {} } }]);
		await press(page, back);
		await page.waitForFunction(() => window.core.calls.some(([name]) => name === "forget_model_choice"));
		await page.waitForFunction((back) => !document.body.innerText.includes(back), {}, back);
		expect(await calls(page, "forget_model_choice")).toEqual([{ agent: "a2" }]);
		await page.done();
	}, 60_000);

	const yes = "[data-setting=paid] input[role=switch]";
	const checked = (page: Page) => page.$eval(yes, (e) => (e as HTMLInputElement).checked);

	test("asks one yes about money, off until given", async () => {
		const page = await onModels({ state: withAgents({ paidGoesOn: false }) });
		await unfold(page, "Altro");
		await has(page, "Se i piani finiscono, continua con gli account a consumo");
		expect(await checked(page)).toBe(false);
		await page.click(yes);
		await announced(page, "Salvato");
		expect(await calls(page, "set_paid_goes_on")).toEqual([{ on: true }]);
		expect(await checked(page)).toBe(true);
		// It is the person's, not one agent's.
		await press(page, "Ada", "[data-setting=speed] label");
		await page.waitForFunction((yes) => !document.querySelector(yes), {}, yes);
		await page.done();
	}, 60_000);

	test("asks nothing about money of a person who has not both a plan and a key", async () => {
		const page = await onModels();
		await unfold(page, "Altro");
		await page.waitForSelector("[data-team]");
		expect(await page.$(yes)).toBeNull();
		await page.done();
	}, 60_000);

	test("draws a job stopped at a plan's limit as a card that says when it restarts, with what to do", async () => {
		const page = await open(STOPPED, {});
		await openTalk(page, "Catalogo di primavera");
		await has(page, "Il piano Claude è finito");
		expect(await text(page)).toContain("Riparte da solo alle");
		expect(await text(page)).toContain("Non devi fare niente.");
		expect(await text(page)).not.toMatch(/anthropic|«|»|Fai così ogni volta/);
		// Nothing that spends money stands out.
		expect(await page.$$eval("[data-notice=account] button[class*=main]", (all) => all.length)).toBe(0);
		await press(page, "Continua a consumo");
		await has(page, "Fai così ogni volta");
		await has(page, "Sto ripartendo");
		expect(await calls(page, "go_on_job")).toEqual([{ conversation: "c1", always: false }]);
		await press(page, "Fai così ogni volta");
		await page.waitForFunction(() => window.core.calls.filter(([name]) => name === "go_on_job").length === 2);
		expect((await calls(page, "go_on_job"))[1]).toEqual({ conversation: "c1", always: true });
		await page.waitForFunction(() => !document.querySelector("main")?.textContent?.includes("Fai così ogni volta"));
		await press(page, "Non ripartire", "[data-notice=account] button");
		await page.waitForFunction(() => window.core.calls.some(([name]) => name === "stop"));
		expect(await calls(page, "stop")).toEqual([{ conversation: "c1" }]);
		await press(page, "Scegli un altro modello");
		await unfold(page, "Altro");
		await page.waitForSelector(yes);
		await page.done();
	}, 60_000);

	test("stops a waiting job from its field and by the keys, and shows and takes back its yes", async () => {
		const state = STOPPED.state as { conversations: { id: string }[] };
		const paying = state.conversations.map((talk) => (talk.id === "c1" ? { ...talk, paying: true } : talk));
		const page = await open({ state: { ...state, conversations: paying } }, {});
		await openTalk(page, "Catalogo di primavera");
		await page.waitForSelector('button[aria-label^="Non ripartire"]');
		await page.keyboard.down("Control");
		await page.keyboard.press("Period");
		await page.keyboard.up("Control");
		await page.waitForFunction(() => window.core.calls.some(([name]) => name === "stop"));
		await press(page, "Smetti", "[data-paying] button");
		await page.waitForFunction(() => window.core.calls.some(([name]) => name === "stop_paying"));
		expect(await calls(page, "stop_paying")).toEqual([{ conversation: "c1" }]);
		await page.done();
	}, 60_000);

	test("keeps of a profile's row only what the person chose of what is paid by use", async () => {
		const page = await onModels({ state: models({ paidGoesOn: true }) });
		await unfold(page, EACH);
		await unfold(page, "Lavori semplici");
		await choose(page, "Claude Sonnet 5.6", "Studio");
		await page.waitForFunction(() => window.core.calls.some(([name]) => name === "set_model_choice"));
		const [saved] = (await calls(page, "set_model_choice")) as { choice: { chains: { simple: object[] } } }[];
		// The reserve paid by use was the profile's, shown by the yes: it is not made theirs.
		expect(saved?.choice.chains.simple).toEqual([{ account: "a2", model: "claude-sonnet-5-6" }]);
		await page.done();
	}, 60_000);

	test("says nothing to choose with no account, and what to do first", async () => {
		const page = await onModels({ state: models({ accounts: [] }) });
		await has(page, "Collega il tuo primo account");
		expect(await page.$("#choices")).toBeNull();
		expect(await calls(page, "model_choices")).toEqual([]);
		await page.done();
	}, 60_000);
});

// ---- Every state, in both languages and themes, on a phone and a desktop.

/** Without `talk` the state is a state of the page of the models. */
type State = { seed: Seeded; talk?: string; go?(page: Page, lang: Lang): Promise<void> };

/** A job that stopped at the limit of a plan, with a key that waits for a yes. */
const STOPPED: Seeded = (() => {
	const resumes = NOW + 7_200_000;
	const state = atWork([
		did("m2", {
			did: "notice",
			notice: {
				notice: "account",
				provider: "anthropic",
				name: "Anthropic (Claude Pro/Max)",
				account: null,
				by_use: false,
				fault: { is: "limited", back_at: resumes },
				paid_off: true,
			},
		}),
	]) as { conversations: { id: string }[] };
	return {
		state: {
			...state,
			conversations: state.conversations.map((talk) =>
				talk.id === "c1" ? { ...talk, stands: "waits", resumes_at: resumes } : { ...talk, resumes_at: null },
			),
			providers: PROVIDERS,
			accounts: ACCOUNTS,
			offered: OFFERED,
			profiles: PROFILES,
			paidGoesOn: false,
		},
	};
})();

/** What the profiles take while the key waits: nothing of it. */
const UNPAID = Object.fromEntries(
	Object.entries(PROFILES).map(([profile, kinds]) => [
		profile,
		Object.fromEntries(
			Object.entries(kinds).map(([kind, chain]) => [
				kind,
				(chain as { account: string }[]).filter((pick) => pick.account !== "a4"),
			]),
		),
	]),
);

const say = (lang: Lang, it: string, en: string) => (lang === "it" ? it : en);

const STATES: Record<string, State> = {
	accounts: { seed: { state: models({ plans: ["s2"] }) } },
	empty: { seed: { state: models({ accounts: [] }) } },
	"money-off": { seed: { state: models({ paidGoesOn: false, profiles: UNPAID }) } },
	"money-on": { seed: { state: models({ paidGoesOn: true }) } },
	"money-stopped": { seed: STOPPED, talk: "Catalogo di primavera" },
	// After a yes for this job, the yes for every time.
	"money-yes": {
		seed: STOPPED,
		talk: "Catalogo di primavera",
		async go(page, lang) {
			await press(page, say(lang, "Continua a consumo", "Go on, paid by use"));
			await has(page, say(lang, "Fai così ogni volta", "Do this every time"));
			await has(page, say(lang, "Sto ripartendo", "Starting again"));
		},
	},
	// Where the list of the jobs is a screen of its own, it is opened.
	"money-list": {
		seed: STOPPED,
		talk: "Catalogo di primavera",
		async go(page, lang) {
			const jobs = await page.$(`::-p-aria(${say(lang, "Lavori", "Jobs")}[role="button"])`);
			await jobs?.click();
			await has(page, say(lang, "Riparte alle", "Restarts at"));
		},
	},
	// A chain changed by hand, with places that cannot answer now, for an agent with a choice of its own.
	"choices-states": {
		seed: {
			state: withAgents({
				choices: {
					"": {
						profile: "balanced",
						chains: {
							chat: [
								{ account: "a1", model: "claude-opus-5-6" },
								{ account: "a4", model: "deepseek-v4-pro" },
								{ account: "a3", model: "gpt-6.2-sol" },
								{ account: "gone", model: "claude-sonnet-5-6" },
							],
						},
					},
				},
				offered: OFFERED.map((one, at) => (at === 0 ? { ...one, state: "limited", back_at: NOW + 3_600_000 } : one)),
			}),
		},
	},
	"choices-open": {
		seed: { state: models({ paidGoesOn: true }) },
		async go(page, lang) {
			await unfold(page, say(lang, EACH, "Choose for each kind of work"));
			await unfold(page, say(lang, "Lavori complessi", "Complex work"));
			await press(page, say(lang, "Aggiungi una riserva", "Add a reserve"));
			await unfold(page, say(lang, "Altro", "More"));
		},
	},
	"all-providers": {
		seed: { state: models({ accounts: [] }) },
		async go(page, lang) {
			await holding(page, say(lang, "fornitore", "provider"));
			await has(page, "Amazon Bedrock");
		},
	},
	"key-providers": {
		seed: { state: models({ accounts: [] }) },
		async go(page, lang) {
			await holding(page, say(lang, "hiave API", "API key"));
			await has(page, "DeepSeek");
		},
	},
	"before-a-code": {
		seed: { state: models({ accounts: [] }) },
		async go(page) {
			await holding(page, "ChatGPT");
			const id = await begun(page);
			const deaf = signing({ ...HEARD, id, way: "openai-codex", provider: "openai-codex" });
			await page.evaluate((s) => window.core.signIns([s]), deaf);
			await page.waitForSelector("[data-inline]");
		},
	},
	risk: {
		seed: { state: models({ accounts: [] }) },
		async go(page, lang) {
			await holding(page, say(lang, "fornitore", "provider"));
			await holding(page, "Qwen Portal");
			await page.waitForSelector("[data-inline]");
		},
	},
	remove: {
		seed: { state: models({ plans: ["s2"] }) },
		async go(page, lang) {
			await onAccount(page, "a2", say(lang, "Scollega", "Disconnect"));
			await page.waitForSelector("[data-inline]");
		},
	},
	rename: {
		seed: { state: models() },
		async go(page, lang) {
			await onAccount(page, "a2", say(lang, "Rinomina", "Rename"));
			await page.waitForSelector("[data-inline]");
		},
	},
	starting: {
		seed: { state: models({ accounts: [] }), silent: ["start_model_sign_in"] },
		async go(page) {
			await holding(page, "Copilot");
			await page.waitForSelector("#accounts ~ * [data-wait]");
		},
	},
	"start-refused": {
		seed: { state: models({ accounts: [] }), fails: { start_model_sign_in: "busy" } },
		async go(page) {
			await holding(page, "Copilot");
			await page.waitForSelector("[data-tone=warning]");
		},
	},
	loading: { seed: { state: models(), silent: ["model_accounts"] } },
	"choices-loading": {
		seed: { state: models(), silent: ["model_choices"] },
		async go(page) {
			await page.waitForSelector('[data-of="rows"]');
		},
	},
	"no-accounts-service": { seed: { state: models(), fails: { model_providers: "no_accounts" } } },
	...Object.fromEntries(
		Object.entries(SIGN_INS).map(([name, signIn]) => [
			`signin-${name}`,
			{ seed: { state: models({ signIns: [signIn] }) } },
		]),
	),
};

async function show(name: string, shown: Shown) {
	const state = STATES[name] as State;
	const page = await open(state.seed, shown);
	if (state.talk) await openTalk(page, state.talk);
	else await settings(page, shown.lang);
	if (state.talk) await page.waitForSelector("[data-notice]");
	else if (name === "loading") await has(page, shown.lang === "en" ? "Loading your accounts" : "Carico i tuoi account");
	else if (name === "no-accounts-service") await page.waitForSelector("[data-tone=warning]");
	else await page.waitForSelector("#accounts");
	await state.go?.(page, shown.lang ?? "it");
	await settle(page);
	return page;
}

test.each((["it", "en"] as const).flatMap((lang) => [390, 1280].map((width) => ({ lang, width }))))(
	"every state is accessible in both themes, can be hit, and fits larger text, in $lang at $width px",
	async ({ lang, width }) => {
		for (const name of Object.keys(STATES)) {
			const page = await show(name, { lang, width });
			await page.evaluate(axe.source);
			// No window over the settings, in any state.
			if (!STATES[name]?.talk) expect(await page.$("dialog[open]"), name).toBeNull();
			expect(await violations(page), `${name}, light`).toEqual([]);
			await scheme(page, "dark");
			expect(await violations(page), `${name}, dark`).toEqual([]);
			if (width < 600) expect(await tooSmall(page), name).toEqual([]);
			await page.addStyleTag({ content: ":root { font-size: 150%; }" });
			await settle(page);
			expect(await misfits(page), `${name}, larger text`).toEqual([]);
			await page.done();
		}
	},
	600_000,
);

test.runIf(process.env.VERA_PICTURES)(
	"takes a picture of every state",
	async () => {
		const folder = process.env.VERA_PICTURES as string;
		mkdirSync(folder, { recursive: true });
		for (const lang of ["it", "en"] as const)
			for (const theme of ["light", "dark"] as const)
				for (const width of [390, 1280])
					for (const name of Object.keys(STATES)) {
						const page = await show(name, { lang, theme, width, height: 800 });
						// The settings scroll on their own: the window is made as tall as the page, to see all of it.
						const tall = await page.evaluate(() => {
							const section = document.querySelector("main section[aria-labelledby=settings-page]");
							return section ? section.scrollHeight + 120 : 800;
						});
						await page.setViewport({
							width,
							height: Math.max(800, tall),
							hasTouch: width < 600,
							isMobile: width < 600,
						});
						await settle(page);
						const file = `${name}-${lang}-${width}-${theme}.png`;
						await page.screenshot({ path: join(folder, file) as `${string}.png` });
						await page.done();
					}
	},
	1_200_000,
);
