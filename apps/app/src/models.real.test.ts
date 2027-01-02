// @vitest-environment node
// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* Every kind of sign-in walked from the page to its end: the page's commands are answered by the device core, a real
   server and the account service, with stand-ins for the providers. The server's test that runs this says where the
   bridge is (`crates/server/tests/models/page.rs`). */
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import axe from "axe-core";
import type { ElementHandle, Page } from "puppeteer-core";
import { expect, test } from "vitest";
import {
	atWork,
	beside,
	calls,
	did,
	has,
	open,
	openTalk,
	press,
	serveApp,
	settle,
	text,
	violations,
} from "../test/harness";

serveApp();

const BRIDGE = process.env.VERA_BRIDGE;
const TEAMS = JSON.parse(process.env.VERA_TEAMS ?? "{}") as Record<string, string>;

const WORDS = {
	it: {
		menu: "Il tuo menu",
		page: "Modelli e account",
		confirm: "Conferma",
		close: "Chiudi",
		cancel: "Annulla il collegamento",
		other: "Altro fornitore",
		apiKey: "Chiave API",
		inBrowser: "Continua nel browser",
		open: "Apri il browser",
		copyAndOpen: "Copia il codice e apri il browser",
		go: "Continua",
		setting: "Sicurezza e accesso",
		done: "Fatto. Torna in Vera.",
		denied: "Accesso rifiutato",
		other_account: "Hai usato un altro account",
		refused: "Il fornitore ha rifiutato il collegamento",
		emailCode: "Codice ricevuto per email",
		again: "Accedi di nuovo",
		expired: "Accesso scaduto",
		rename: "Rinomina",
		name: "Salva",
		remove: "Scollega",
		last: "si fermano finché non colleghi di nuovo",
		works: "Funziona",
	},
	en: {
		menu: "Your menu",
		page: "Models and accounts",
		confirm: "Confirm",
		close: "Close",
		cancel: "Cancel the connection",
		other: "Another provider",
		apiKey: "API key",
		inBrowser: "Go on in your browser",
		open: "Open the browser",
		copyAndOpen: "Copy the code and open the browser",
		go: "Continue",
		setting: "Security and login",
		done: "Done. Go back to Vera.",
		denied: "Access refused",
		other_account: "You used a different account",
		refused: "The provider refused the connection",
		emailCode: "Code sent to your email",
		again: "Sign in again",
		expired: "Sign-in expired",
		rename: "Rename",
		name: "Save",
		remove: "Disconnect",
		last: "stops until you connect",
		works: "Working",
	},
};
type Lang = keyof typeof WORDS;

const post = async (path: string, body: unknown) =>
	(
		await fetch(`${BRIDGE}${path}`, {
			method: "POST",
			body: JSON.stringify(body),
			headers: { "content-type": "application/json" },
		})
	).json();
const standIn = (said: object) => post("/stand-in", said) as Promise<{ back: string }>;

/** One person's app on the models page, and what a person does there and at the providers. */
async function walker(app: string, lang: Lang, width: number) {
	const say = WORDS[lang];
	const spaces = [
		{ id: "s1", kind: "personal", name: "Luca", role: "owner" },
		{ id: TEAMS[app], kind: "team", name: "Studio Nord", role: "owner" },
	];
	// A conversation of the team, told that its words wait for a yes: the server's own side of it is in the bridge.
	const notice = did("m2", { did: "notice", notice: { notice: "ask_plan", space: TEAMS[app] } });
	const page = await open(
		{ bridge: true, state: atWork([notice], beside(), { spaces }) },
		{
			lang,
			width,
			before: (page) =>
				page.exposeFunction("__bridge", (command: string, args: object) => post("/invoke", { app, command, args })),
		},
	);
	page.setDefaultTimeout(60_000);
	const toModels = async () => {
		// Loaded again, the app is still where it was.
		if (!(await page.$("[data-settings-pages]"))) {
			await press(page, say.menu);
			await page.click("[role=menu] button:last-child");
			await page.waitForSelector("[data-settings-pages]");
			await press(page, say.page, "[data-settings-pages] button");
		}
		await page.waitForSelector("#accounts");
	};
	await toModels();
	await page.evaluate(axe.source);

	/** How many pages the app had opened before the last press. */
	let seen = 0;
	const mark = async () => {
		seen = (await calls(page, "open_link")).length;
	};
	/** Presses the button that holds these words, once it is there. */
	const holding = async (words: string) => {
		const button = await page.waitForFunction(
			(words) =>
				[...document.querySelectorAll<HTMLButtonElement>("main button, dialog[open] button")].find(
					// The chains of the choice name models of the same providers: they are not what is meant.
					(b) =>
						b.textContent?.includes(words) &&
						b.offsetParent !== null &&
						!b.disabled &&
						!b.closest("[aria-labelledby=choices]"),
				),
			{},
			words,
		);
		// What was waited for is a button.
		const element = button.asElement() as ElementHandle<Element>;
		await mark();
		await element.click();
	};
	const status = (status: string) => page.waitForSelector(`[data-status=${status}]`);
	const accessible = async (state: string) => {
		expect(await violations(page), `${app}: ${state}`).toEqual([]);
		const folder = process.env.VERA_PICTURES;
		if (!folder) return;
		mkdirSync(folder, { recursive: true });
		for (const theme of ["light", "dark"] as const) {
			await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: theme }]);
			await settle(page);
			await page.screenshot({ path: join(folder, `real-${state}-${lang}-${width}-${theme}.png`) as `${string}.png` });
		}
		await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
	};
	/** Presses a drawing, or a button named for more than it shows, once it is there. */
	const pressed = async (name: string) => {
		const button = await page.waitForSelector(`main button[aria-label="${name}"]`);
		await mark();
		await button?.click();
	};
	/** The page that the app opened by itself for what was last pressed, once it did. */
	const opened = async () => {
		await page.waitForFunction(
			(seen) => window.core.calls.filter(([name]) => name === "open_link").length > seen,
			{},
			seen,
		);
		return (await calls(page, "open_link")).at(-1)?.address as string;
	};
	/** The person signs in on the provider's page, which sends the browser somewhere. */
	const signedIn = async (account: string) => (await standIn({ browse: { url: await opened(), account } })).back;
	/** The person confirms on the provider's page, which shows the code of the app. */
	const approve = async (account: string) =>
		standIn({ approve: { shown: `${await opened()} ${await text(page)}`, account } });
	const typed = async (words: string) => {
		const field = await page.waitForSelector("[data-status=working] form input");
		await field?.type(words);
		await press(page, say.confirm);
	};
	/** Closes the card of a sign-in that ended: the settings have a cross of their own, above it. */
	const closed = async () =>
		(await page.waitForSelector(`main button[aria-describedby][aria-label="${say.close}"]`))?.click();
	const connected = async (state: string) => {
		await status("connected");
		await accessible(state);
		await closed();
		await page.waitForFunction(() => !document.querySelector("[data-status]"));
	};
	/** The browser comes back to this device, and ends on a page that says `words`. */
	const comesBack = async (back: string, words: string = say.done, state = "done") => {
		const tab = await page.browser().newPage();
		try {
			await tab.setExtraHTTPHeaders({ "accept-language": lang });
			await tab.setViewport({ width, height: 700 });
			await tab.goto(back.replace("localhost", "127.0.0.1"), { waitUntil: "load" });
			expect(await tab.$eval("h1", (h) => h.textContent)).toBe(words);
			await tab.evaluate(() => document.fonts.ready);
			const folder = process.env.VERA_PICTURES;
			if (!folder) return;
			mkdirSync(folder, { recursive: true });
			for (const theme of ["light", "dark"] as const) {
				await tab.emulateMediaFeatures([{ name: "prefers-color-scheme", value: theme }]);
				// Past the entrance of the words.
				await tab.evaluate(() =>
					Promise.all(
						document
							.getAnimations()
							.filter((a) => a.effect?.getTiming().iterations === 1)
							.map((a) => a.finished),
					),
				);
				await tab.screenshot({
					path: join(folder, `browser-${state}-${lang}-${width}-${theme}.png`) as `${string}.png`,
				});
			}
		} finally {
			await tab.close();
		}
	};
	const provider = async (name: string) => {
		await holding(say.other);
		await holding(name);
	};
	const restart = async () => {
		await post("/invoke", { app, command: "restart" });
		await page.reload({ waitUntil: "networkidle0" });
		await page.evaluate(axe.source);
		await toModels();
	};
	const reload = async () => {
		await page.reload({ waitUntil: "networkidle0" });
		await page.evaluate(axe.source);
		await toModels();
	};
	return {
		page,
		say,
		holding,
		pressed,
		status,
		accessible,
		opened,
		signedIn,
		approve,
		typed,
		connected,
		closed,
		comesBack,
		provider,
		restart,
		reload,
	};
}

const VIEWS = [
	["it", 390],
	["en", 1280],
] as const;

test.runIf(BRIDGE).each(VIEWS)(
	"walks the sign-ins of a page that comes back, a pasted address and a code, in %s at %d px",
	async (lang, width) => {
		const w = await walker(lang, lang, width);
		const { page, say } = w;

		// The browser opens at the press, comes back by itself to this device, and says so.
		await w.holding("Claude");
		const claude = await w.opened();
		await has(page, say.inBrowser);
		await w.accessible("browser");
		await w.comesBack((await standIn({ browse: { url: claude, account: "sara" } })).back);
		await w.connected("connected");
		await has(page, "42%");
		await w.accessible("accounts-usage");

		// Refused at the provider.
		await w.holding("Claude");
		const back = new URL((await standIn({ browse: { url: await w.opened(), account: "sara" } })).back);
		back.search = `error=access_denied&state=${back.searchParams.get("state")}`;
		await w.comesBack(back.href, say.denied, "refused");
		await w.status("failed");
		await w.closed();

		// Another program holds the port of the return: a code stands in, after one yes to what it needs.
		const holder = createServer();
		const held = () =>
			new Promise<boolean>((done) => {
				holder.once("error", () => done(false));
				holder.listen(1455, "127.0.0.1", () => done(true));
			});
		// The app before this one lets go of it a few seconds after its last page.
		await expect.poll(held, { timeout: 30_000 }).toBe(true);
		await w.holding("ChatGPT");
		await has(page, say.setting);
		await w.accessible("before-a-code");
		await settle(page);
		await press(page, say.go, "dialog button");
		await page.waitForSelector("output");
		await w.accessible("code");
		await w.holding(say.copyAndOpen);
		await w.approve("sara");
		await w.connected("connected-code");
		holder.close();

		// A return to another program: only pasting works.
		await w.provider("GitLab Duo Agent");
		await w.holding(say.open);
		await w.typed(await w.signedIn("sara"));
		await w.connected("connected-gitlab");

		// Cancelled, it is gone.
		await w.holding("Claude");
		await w.opened();
		await w.pressed(say.cancel);
		await page.waitForFunction(() => !document.querySelector("[data-status]"));

		// An expired account signs in again in its place, and not with another account.
		await standIn({ settings: { tokenSeconds: 1 } });
		await w.holding("ChatGPT");
		await w.comesBack(await w.signedIn("sara"));
		await w.connected("connected-short");
		await standIn({ settings: { tokenSeconds: 3600, refuseRefresh: true } });
		await w.reload();
		await has(page, say.expired);
		await w.accessible("expired-account");
		await standIn({ settings: { refuseRefresh: false } });
		await w.pressed(say.again);
		await w.comesBack(await w.signedIn("giulia"), say.other_account, "other-account");
		await w.status("failed");
		await w.accessible("other-account");
		await w.closed();
		await w.pressed(say.again);
		await w.comesBack(await w.signedIn("sara"));
		await w.connected("connected-again");
		await page.waitForFunction((words) => !document.body.innerText.includes(words), {}, say.expired);
		await page.done();
	},
	600_000,
);

test.runIf(BRIDGE).each(VIEWS)(
	"walks keys, steps, approval, a refusal, a code that expires and an app closed midway, in %s at %d px",
	async (lang, width) => {
		const w = await walker(`${lang}-2`, lang, width);
		const { page, say } = w;

		// A key.
		await w.holding(say.apiKey);
		await w.holding("DeepSeek");
		await w.accessible("key-first");
		await w.holding(say.open);
		await page.waitForSelector("input[type=password]");
		await w.accessible("key");
		await w.typed("key-sara");
		await w.connected("connected-key");

		// Refused.
		await w.provider("DeepSeek");
		await w.holding(say.open);
		await w.typed("key-bad");
		await w.status("failed");
		await has(page, say.refused);
		await w.accessible("refused");
		await w.closed();

		// A code on the provider's page, with nothing asked before it.
		await w.holding("Copilot");
		await page.waitForSelector("output");
		await w.holding(say.copyAndOpen);
		await w.approve("sara");
		await w.connected("connected-copilot");

		// An email and the code sent to it.
		await w.provider("Perplexity");
		await w.typed("sara@example.com");
		// The next question, and not the field of this one.
		await has(page, say.emailCode);
		await w.typed("123456");
		await w.connected("connected-perplexity");

		// A yes on the provider's page.
		await w.provider("Cursor");
		await w.approve("sara");
		await w.connected("connected-cursor");

		// A code left to expire.
		await standIn({ settings: { deviceSeconds: 2 } });
		await w.provider("Kimi Code (China)");
		await w.status("failed");
		await w.accessible("code-expired");
		await w.closed();
		await standIn({ settings: { deviceSeconds: 600 } });

		// Closed while the browser is in front, the app is still there for it when it comes back.
		await w.holding("Claude");
		const url = await w.opened();
		await has(page, say.inBrowser);
		await w.restart();
		// Loaded again, the card has opened nothing: it offers to.
		await has(page, say.open);
		await w.accessible("after-restart");
		await w.comesBack((await standIn({ browse: { url, account: "sara" } })).back);
		await w.connected("connected-after-restart");

		// A name, and then the team's words: told they wait, from the notice to the yes, and they leave.
		const words = () => post("/words", { app: `${lang}-2` }) as Promise<{ asked: boolean; left: boolean }>;
		const onCard = async (title: string, name: string) => {
			const id = await page.evaluate(
				(title) => [...document.querySelectorAll("article h4")].find((h) => h.textContent === title)?.id,
				title,
			);
			await page.click(`article[aria-labelledby=${id}] button[aria-label="${name}"]`);
		};
		await onCard("DeepSeek", say.rename);
		await page.type("dialog input", "Studio");
		await press(page, say.name);
		await has(page, "Studio\n");
		await expect.poll(words, { timeout: 60_000 }).toEqual({ asked: true, left: false });
		while (await page.$("[data-settings-pages]")) await page.goBack();
		await openTalk(page, "Catalogo di primavera");
		await page.waitForSelector("[data-notice=ask_plan] a");
		await w.accessible("notice-yes");
		await page.click("[data-notice=ask_plan] a");
		await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "switch");
		await w.accessible("asked-yes");
		await page.keyboard.press("Space");
		await expect.poll(words, { timeout: 60_000 }).toEqual({ asked: true, left: true });
		// The team's, and not the one about money above it.
		await page.click("[data-team] input[role=switch]");
		await page.waitForFunction(async () => (await window.__bridge("team_plans", {})).ok.length === 0);
		await w.accessible("accounts-all");
		await onCard("Studio", say.remove);
		await page.waitForSelector("dialog[open]");
		expect(await page.$eval("dialog[open]", (e) => (e as HTMLElement).innerText)).toContain(say.last);
		await w.accessible("remove");
		await press(page, say.remove, "dialog button");
		await page.waitForFunction(() => ![...document.querySelectorAll("h4")].some((h) => h.textContent === "Studio"));
		await page.done();
	},
	600_000,
);
