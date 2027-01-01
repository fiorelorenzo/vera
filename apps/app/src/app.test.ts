// @vitest-environment node
// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* What the app does. */
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "puppeteer-core";
import { describe, expect, test } from "vitest";
import {
	announced,
	calls,
	field,
	has,
	mine,
	NOW,
	open,
	openTalk,
	press,
	rows,
	serveApp,
	talk,
	text,
	theirs,
	world,
} from "../test/harness";

serveApp();

// ---- The list and starting.

describe("the list", () => {
	test("says when there is nothing, and a conversation starts at once also with no connection", async () => {
		const page = await open({ state: { connection: "offline" } }, { width: 390 });
		await has(page, "Nessuna richiesta");
		await has(page, "Nessuna connessione");
		await page.type("textarea", "Preventivo per Giulia Conti");
		await page.keyboard.down("Shift");
		await page.keyboard.press("Enter");
		await page.keyboard.up("Shift");
		await page.type("textarea", "con le foto");
		await press(page, "Invia");
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Preventivo per Giulia Conti");
		await has(page, "In attesa di invio");
		expect(await calls(page, "start")).toEqual([
			{ space: "s1", title: "Preventivo per Giulia Conti", reach: "private" },
		]);
		expect((await calls(page, "say")).map((args) => args.text)).toEqual(["Preventivo per Giulia Conti\ncon le foto"]);
		expect(await field(page)).toBe("");
		await page.goBack();
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Vera");
		expect(await page.$eval("nav li", (row) => row.textContent)).toContain("In attesa di invio");
		await page.done();
	}, 30_000);

	test("is by space when there are several, the last one touched first", async () => {
		const one = await open();
		expect(await one.$$eval("nav h3", (all) => all.length)).toBe(0);
		expect(await one.$$eval("nav li", (all) => all.map((row) => row.textContent?.slice(0, 8)))).toEqual([
			"Catalogo",
			"Visita a",
		]);
		await one.done();
		const two = await open({
			state: world({
				spaces: [
					{ id: "s2", kind: "team", name: "Studio Nord", role: "member" },
					{ id: "s1", kind: "personal", name: "Luca", role: "owner" },
				],
				conversations: [talk("c1", "Ferie", NOW - 5), talk("c9", "Sito dello studio", NOW, "s2")],
			}),
		});
		expect(await two.$$eval("nav h3", (all) => all.map((h) => h.textContent))).toEqual(["Personale", "Studio Nord"]);
		// A new one goes where it is chosen.
		await press(two, "Studio Nord", "main label");
		await two.type("textarea", "Orari di gennaio");
		await two.keyboard.press("Enter");
		await two.waitForFunction(() => document.querySelector("h1")?.textContent === "Orari di gennaio");
		expect((await calls(two, "start"))[0]?.space).toBe("s2");
		await two.done();
	}, 30_000);

	test("says what has not left and what was begun", async () => {
		const page = await open({
			state: world({
				connection: "offline",
				messages: { c1: [mine("m1", "Uno", "waiting"), mine("m2", "Due", "waiting")], c2: [] },
				drafts: { c2: "mezza frase" },
			}),
		});
		const lines = await page.$$eval("nav li", (all) => all.map((row) => row.textContent));
		expect(lines[0]).toContain("2 messaggi in attesa di invio");
		expect(lines[1]).toContain("Bozza");
		await page.done();
	}, 30_000);
});

// ---- Writing.

describe("writing", () => {
	test("keeps a draft for each conversation, also when the app is started again", async () => {
		const page = await open();
		await openTalk(page, "Catalogo di primavera");
		await page.type("textarea", "Per Sara: ");
		await openTalk(page, "Visita al cantiere");
		expect(await field(page)).toBe("");
		await page.type("textarea", "Chiedi l'orario");
		await page.reload({ waitUntil: "networkidle0" });
		await page.waitForSelector("textarea");
		expect(await field(page)).toBe("Chiedi l'orario");
		await openTalk(page, "Catalogo di primavera");
		expect(await field(page)).toBe("Per Sara: ");
		await page.focus("textarea");
		await page.keyboard.press("Enter");
		await page.waitForFunction(() => document.querySelector("textarea")?.value === "");
		expect(await page.evaluate(() => window.core.state.drafts)).toEqual({ c2: "Chiedi l'orario" });
		await page.done();
	}, 30_000);

	test("sends with Enter, and Shift+Enter starts a line", async () => {
		const page = await open();
		await openTalk(page, "Visita al cantiere");
		await page.focus("textarea");
		await page.keyboard.type("prima");
		await page.keyboard.down("Shift");
		await page.keyboard.press("Enter");
		await page.keyboard.up("Shift");
		await page.keyboard.type("seconda");
		expect(await calls(page, "say")).toEqual([]);
		await page.keyboard.press("Enter");
		await page.waitForFunction(() => document.querySelector("textarea")?.value === "");
		expect((await calls(page, "say")).map((args) => args.text)).toEqual(["prima\nseconda"]);
		await page.done();
	}, 30_000);

	test("says that a text is too long before it is sent", async () => {
		const page = await open({ state: world(), longest: 20 });
		await openTalk(page, "Visita al cantiere");
		// Two bytes each: the limit is in bytes.
		await page.type("textarea", "èèèèèèèèèèè");
		await has(page, "Troppo lungo: togli circa 2 caratteri");
		expect(await page.$eval('button[aria-label="Invia"]', (b) => (b as HTMLButtonElement).disabled)).toBe(true);
		await page.keyboard.press("Enter");
		expect(await calls(page, "say")).toEqual([]);
		await page.keyboard.press("Backspace");
		await page.waitForFunction(() => !document.body.innerText.includes("Troppo lungo"));
		await page.keyboard.press("Enter");
		await page.waitForFunction(() => document.querySelector("textarea")?.value === "");
		await page.done();
	}, 30_000);

	test("has no talk button while there is no voice", async () => {
		const page = await open();
		expect(await page.$('button[aria-label="Parla"]')).toBeNull();
		await page.done();
	});

	test("keeps the field above a keyboard that covers the screen", async () => {
		const page = await open({ state: world() }, { width: 390, height: 800 });
		await openTalk(page, "Catalogo di primavera");
		// What a phone does when the keys come up: less is seen.
		await page.setViewport({ width: 390, height: 420, hasTouch: true, isMobile: true });
		await page.waitForFunction(() => {
			const box = (document.querySelector("textarea") as Element).getBoundingClientRect();
			return box.bottom <= 420 && box.top > 200;
		});
		await page.done();
	}, 30_000);
});

// ---- What an agent writes.

describe("the text of an agent", () => {
	test("is drawn as Markdown and never as a page", async () => {
		const page = await open();
		const requests: string[] = [];
		page.on("request", (request) => requests.push(request.url()));
		await openTalk(page, "Catalogo di primavera");
		// Drawn and on show: it is built before the conversation is brought to its end, and seen only then.
		await page.waitForSelector("[data-how] table", { visible: true });
		await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-message="m2"]')?.innerText);
		const seen = await page.evaluate(() => {
			const answer = document.querySelector('[data-message="m2"]') as HTMLElement;
			return {
				hacked: (window as unknown as { hacked?: boolean }).hacked ?? false,
				tags: answer.querySelectorAll("img, script, iframe, form, input").length,
				links: [...answer.querySelectorAll("a")].map((a) => a.getAttribute("href")),
				text: answer.innerText,
				bold: answer.querySelector("strong")?.textContent,
				ordered: answer.querySelectorAll("ol li").length,
			};
		});
		expect(seen.hacked).toBe(false);
		expect(seen.tags).toBe(0);
		expect(seen.links).toEqual([
			"https://example.com/scheda?a=1&b=2",
			"http://www.example.com/",
			"https://example.com/pianta.png",
		]);
		expect(seen.text).toContain('<img src="x" onerror=');
		expect(seen.text).toContain("non aprire & fine.");
		expect(seen.bold).toBe("riepilogo");
		expect(seen.ordered).toBe(2);
		expect(requests.filter((url) => url.includes("example.com"))).toEqual([]);
		await page.done();
	}, 30_000);

	test("is shown as written when it is built to break the reader", async () => {
		const deep = `${"> ".repeat(20_000)}in fondo`;
		const page = await open({ state: world({ messages: { c2: [theirs("m1", deep), theirs("m2", "Dopo.")] } }) });
		await openTalk(page, "Visita al cantiere");
		await has(page, "Dopo.");
		await has(page, "in fondo");
		await page.done();
	}, 60_000);

	test("opens a link in the system's browser only after the person has seen the address", async () => {
		const page = await open();
		await openTalk(page, "Catalogo di primavera");
		const where = page.url();
		await press(page, "la scheda", "a");
		await page.waitForSelector("dialog[open]");
		expect(await page.$eval("dialog p", (p) => p.textContent)).toBe("https://example.com/scheda?a=1&b=2");
		await press(page, "Annulla", "dialog button");
		expect(await calls(page, "open_link")).toEqual([]);
		await press(page, "la scheda", "a");
		await press(page, "Apri", "dialog button");
		expect(await calls(page, "open_link")).toEqual([{ address: "https://example.com/scheda?a=1&b=2" }]);
		// A middle click opens nothing either.
		await (await page.$('a[href^="https://example.com/scheda"]'))?.click({ button: "middle" });
		expect((await page.browser().pages()).filter((p) => p.url().includes("example.com"))).toEqual([]);
		expect(page.url()).toBe(where);
		await page.done();
	}, 30_000);

	test("has code that is copied as written, and tables and code that scroll alone", async () => {
		const page = await open({ state: world() }, { width: 390 });
		await openTalk(page, "Catalogo di primavera");
		await press(page, "Copia", "figure button");
		await has(page, "Copiato");
		expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
			"pnpm --filter catalogo build -- --output /tmp/catalogo-di-primavera-con-un-nome-molto-lungo.pdf",
		);
		const widths = await page.evaluate(() => ({
			page: document.documentElement.scrollWidth,
			list: (document.querySelector("[data-groups]") as Element).closest("section")?.scrollWidth,
			alone: [...document.querySelectorAll('pre, section[aria-label="Tabella"]')].map(
				(e) => e.scrollWidth > e.clientWidth,
			),
		}));
		expect(widths).toEqual({ page: 390, list: 390, alone: [true, true] });
		await page.done();
	}, 30_000);

	test("arrives a piece at a time", async () => {
		const page = await open();
		await openTalk(page, "Visita al cantiere");
		await page.evaluate((message) => window.core.add("c2", message), theirs("m9", "Controllo", "writing"));
		await page.waitForSelector('[data-message="m9"][aria-busy="true"]');
		await page.evaluate(() => window.core.grow("c2", "m9", " l'agenda e **confermo**."));
		await has(page, "Controllo l'agenda e confermo.");
		await page.evaluate(() => window.core.put("c2", "m9", { state: { over: "stopped" } }));
		await has(page, "Fermato");
		expect(await page.$('[data-message="m9"][aria-busy="true"]')).toBeNull();
		await page.done();
	}, 30_000);
});

// ---- What waits, what was refused, the connection.

describe("what did not go", () => {
	const returned = (why: string, message = "r1", conversation = "c2", words = "Sposta a venerdì") => ({
		asked: { kind: "message", conversation, message },
		conversation,
		text: words,
		why,
	});

	test.each([
		["outdated", "troppo vecchia per il server", true],
		["too_long", "supera la lunghezza massima", true],
		["not_allowed", "Non hai il permesso", false],
		["unknown", "non esiste più", false],
	] as const)(
		"says why a message was refused: %s",
		async (why, reason, rewritable) => {
			const page = await open({ state: world({ returned: [returned(why)] }) });
			expect(await page.$eval("nav", (nav) => nav.textContent)).toContain("Non inviato");
			await openTalk(page, "Visita al cantiere");
			await has(page, reason);
			await has(page, "Sposta a venerdì");
			const actions = await page.$$eval("main button", (all) =>
				all.map((b) => b.getAttribute("aria-label") ?? b.textContent),
			);
			expect(actions.includes("Modifica")).toBe(rewritable);
			await press(page, rewritable ? "Modifica" : "Elimina", "main button");
			await page.waitForFunction(() => !document.body.innerText.includes("Messaggio non inviato"));
			expect(await field(page)).toBe(rewritable ? "Sposta a venerdì" : "");
			await page.done();
		},
		30_000,
	);

	test("gives back a waiting message that is cancelled", async () => {
		const page = await open({
			state: world({ connection: "offline", messages: { c2: [mine("m5", "Da annullare", "waiting")] } }),
		});
		await openTalk(page, "Visita al cantiere");
		await press(page, "Annulla", "main button");
		await page.waitForFunction(() => document.querySelector("textarea")?.value === "Da annullare");
		expect(await rows(page)).toEqual([]);
		expect(await calls(page, "dismiss")).toEqual([{ asked: { kind: "message", conversation: "c2", message: "m5" } }]);
		await page.done();
	}, 30_000);

	test("shows a conversation that was not started, and lets its text be written again", async () => {
		const refused = {
			asked: { kind: "conversation", conversation: "c7" },
			conversation: "c7",
			text: "Preventivo cucina",
			why: "not_allowed",
		};
		const page = await open({ state: world({ returned: [refused] }) });
		await has(page, "Conversazione non avviata");
		await press(page, "Scrivi di nuovo");
		await page.waitForFunction(() => document.querySelector("textarea")?.value === "Preventivo cucina");
		await page.done();
	}, 30_000);

	test("says that the open conversation is gone", async () => {
		const page = await open();
		await openTalk(page, "Visita al cantiere");
		await page.evaluate(() => window.core.gone("c2"));
		await has(page, "Conversazione non disponibile");
		expect(await page.$("textarea")).toBeNull();
		await page.done();
	}, 30_000);
});

describe("the connection", () => {
	test("is said only when it matters, and what waited is said to have left", async () => {
		const page = await open();
		expect(await text(page)).not.toMatch(/connessione|Connesso/i);
		await openTalk(page, "Visita al cantiere");
		await page.evaluate(() => window.core.connection("offline"));
		await has(page, "Nessuna connessione");
		await has(page, "aggiornate alle");
		// A try to connect does not change what is said.
		await page.evaluate(() => window.core.connection("connecting"));
		await sleep(100);
		await has(page, "Nessuna connessione");
		await page.type("textarea", "Arrivo alle 11");
		await page.keyboard.press("Enter");
		await has(page, "In attesa di invio");
		await press(page, "Riprova");
		expect((await calls(page, "network_back")).length).toBe(1);
		await page.evaluate(() => {
			window.core.connection("online");
			window.core.sendAll();
		});
		await has(page, "Connesso. Inviato 1 messaggio in attesa.");
		await page.waitForFunction(() => !document.querySelector("header")?.textContent?.includes("Connesso."), {
			timeout: 8000,
		});
		await page.done();
	}, 30_000);

	test("says that it was put out as one device too many, and can come back", async () => {
		const page = await open();
		await page.evaluate(() => window.core.connection("too_many_devices"));
		await has(page, "Scollegato: ci sono troppi tuoi dispositivi collegati.");
		await press(page, "Riprova");
		expect(await calls(page, "network_back")).toHaveLength(1);
		await page.done();
	}, 30_000);

	test.each([
		["signed_out", "Il server non accetta questo accesso"],
		["outdated", "troppo vecchia per il server"],
	])(
		"says %s plainly",
		async (now, sentence) => {
			const page = await open();
			await page.evaluate((now) => window.core.connection(now), now);
			await has(page, sentence);
			await page.done();
		},
		30_000,
	);

	test("says that messages are being fetched only when that lasts", async () => {
		const page = await open({
			state: world({
				conversations: [{ ...talk("c3", "Lunga"), behind: true }],
				messages: { c3: [] },
			}),
		});
		await openTalk(page, "Lunga");
		expect(await text(page)).not.toContain("Sto recuperando");
		await has(page, "Sto recuperando i messaggi");
		await page.done();
	}, 30_000);
});

describe("when nothing can be shown", () => {
	test.each([
		["in_use", "Vera è già aperta"],
		["keychain", "Il portachiavi non risponde"],
	])(
		"says why: %s",
		async (problem, title) => {
			const page = await open({ fails: { watch_list: problem, watch_connection: problem, drafts: problem } });
			await has(page, title);
			// Opening it again is the only thing that helps: there is no button that would do nothing. (A copy that does
			// not open is left by signing out, which `way.test.ts` tries.)
			expect(await page.$("button")).toBeNull();
			await page.done();
		},
		30_000,
	);

	test("says that the core does not answer, and can try again", async () => {
		const page = await open({ silent: ["watch_list", "drafts"] });
		await page.waitForFunction(() => document.body.innerText.includes("Vera non risponde"), { timeout: 12_000 });
		expect(await page.$$eval("button", (all) => all.map((b) => b.textContent))).toEqual(["Riprova"]);
		await page.done();
	}, 30_000);
});

// ---- One at a time on a phone, side by side on a large screen, and the keyboard.

describe("the shell", () => {
	test("shows one thing at a time on a phone and both on a large screen", async () => {
		const visible = (page: Page) =>
			page.evaluate(() =>
				[...document.querySelectorAll("nav, main")].map(
					(e) => !!(e as HTMLElement).offsetParent || getComputedStyle(e).position === "fixed",
				),
			);
		const phone = await open({ state: world() }, { width: 390 });
		await openTalk(phone, "Visita al cantiere");
		expect(await visible(phone)).toEqual([false, true]);
		await press(phone, "Indietro");
		await phone.waitForFunction(() => document.querySelector("h1")?.textContent === "Vera");
		// The list of jobs waits behind its button, and the focus is on the title of what is shown.
		expect(await visible(phone)).toEqual([false, true]);
		expect(await phone.evaluate(() => document.activeElement?.textContent)).toBe("Vera");
		await phone.done();
		const desk = await open();
		await openTalk(desk, "Visita al cantiere");
		expect(await visible(desk)).toEqual([true, true]);
		const [list, stage] = await desk.$$eval("nav, main", (all) => all.map((e) => e.getBoundingClientRect().x));
		expect(list).toBeGreaterThan(stage as number);
		// From one conversation to another, back still closes them all.
		await openTalk(desk, "Catalogo di primavera");
		await desk.goBack();
		await desk.waitForFunction(() => document.querySelector("h1")?.textContent === "Vera");
		await desk.done();
	}, 30_000);

	test("is used with the keyboard alone", async () => {
		const page = await open();
		const focused = () =>
			page.evaluate(() => {
				const e = document.activeElement as HTMLElement;
				return e.getAttribute("aria-label") ?? e.textContent?.trim() ?? e.tagName;
			});
		const tabTo = async (name: string) => {
			for (let i = 0; i < 40; i++) {
				if ((await focused()).includes(name)) return;
				await page.keyboard.press("Tab");
			}
			throw new Error(`${name} is not reached`);
		};
		// Writing is where the focus starts.
		expect(await focused()).toBe("Messaggio");
		await page.keyboard.down("Shift");
		for (let i = 0; i < 6 && !(await focused()).includes("Catalogo"); i++) await page.keyboard.press("Tab");
		await page.keyboard.up("Shift");
		await tabTo("Catalogo");
		await page.keyboard.press("Enter");
		await page.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA");
		// The messages arrive after the field: tabbing before they are there would not find what is in them. And the
		// part that scrolls holds the words of the link too, so the link itself is waited for.
		await page.waitForSelector('[data-message="m2"] a');
		const onLink = async () => (await focused()) === "la scheda";
		await page.keyboard.down("Shift");
		for (let i = 0; i < 20 && !(await onLink()); i++) await page.keyboard.press("Tab");
		await page.keyboard.up("Shift");
		expect(await focused()).toBe("la scheda");
		await page.keyboard.press("Enter");
		await page.waitForSelector("dialog[open]");
		await page.keyboard.press("Escape");
		await page.waitForFunction(() => !document.querySelector("dialog[open]"));
		expect(await focused()).toBe("la scheda");
		await page.keyboard.press("Escape");
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Vera");
		await page.done();
	}, 30_000);
});

describe("the person's words are never lost", () => {
	const refused = (why: string) => ({
		asked: { kind: "message", conversation: "c2", message: "r1" },
		conversation: "c2",
		text: "Sposta a venerdì",
		why,
	});

	test("a cancelled message goes under what is already in the field", async () => {
		const page = await open({
			state: world({
				connection: "offline",
				messages: { c2: [mine("m5", "Da annullare", "waiting")] },
				drafts: { c2: "altro" },
			}),
		});
		await openTalk(page, "Visita al cantiere");
		await press(page, "Annulla", "main button");
		await page.waitForFunction(() => document.querySelector("textarea")?.value === "altro\nDa annullare");
		expect(await page.evaluate(() => window.core.state.drafts.c2)).toBe("altro\nDa annullare");
		await page.done();
	}, 30_000);

	test("nothing is dismissed while its text is not saved elsewhere", async () => {
		const page = await open({ state: world({ returned: [refused("too_long")] }), fails: { set_draft: "storage" } });
		await openTalk(page, "Visita al cantiere");
		await press(page, "Modifica", "main button");
		await has(page, "La bozza non viene salvata sul dispositivo.");
		expect(await calls(page, "dismiss")).toEqual([]);
		await has(page, "Messaggio non inviato");
		await page.done();
	}, 30_000);

	test("a conversation that was not started is written again with what was written into it", async () => {
		const conversation = "c7";
		const start = { asked: { kind: "conversation", conversation }, conversation, text: "Preventivo cucina…" };
		const message = { asked: { kind: "message", conversation, message: "r2" }, conversation };
		const page = await open({
			state: world({
				returned: [
					{ ...start, why: "not_allowed" },
					{ ...message, text: "Preventivo cucina per Giulia Conti, con le misure", why: "not_allowed" },
				],
			}),
		});
		await press(page, "Scrivi di nuovo");
		await page.waitForFunction(
			() => document.querySelector("textarea")?.value === "Preventivo cucina per Giulia Conti, con le misure",
		);
		await page.waitForFunction(() => !document.body.innerText.includes("non avviata"));
		expect((await calls(page, "dismiss")).map((args) => args.asked)) // The conversation last: what was begun in it goes with it.
			.toEqual([message.asked, start.asked]);
		await page.done();
	}, 30_000);

	test("what is cancelled while a send is on its way is let go only once it is saved", async () => {
		const page = await open({ state: world({ connection: "offline" }), slow: { say: 1500 } });
		await openTalk(page, "Visita al cantiere");
		await page.type("textarea", "Da annullare");
		await page.keyboard.press("Enter");
		await page.waitForFunction(() => document.body.innerText.includes("Da annullare"));
		await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>("textarea")?.value === "");
		await sleep(1600);
		await page.type("textarea", "Prima");
		await page.keyboard.press("Enter");
		await press(page, "Annulla");
		expect(await calls(page, "dismiss")).toEqual([]);
		await page.waitForFunction(() => window.core.calls.some(([command]) => command === "dismiss"));
		expect(await page.evaluate(() => window.core.state.drafts.c2)).toBe("Da annullare");
		await page.done();
	}, 30_000);

	test("a send that fails after the conversation was left is still said on return", async () => {
		const page = await open({ state: world(), slow: { say: 800 }, fails: { say: "storage" } });
		await openTalk(page, "Visita al cantiere");
		await page.type("textarea", "Confermo");
		await page.keyboard.press("Enter");
		await openTalk(page, "Catalogo di primavera");
		await page.waitForFunction(() => window.core.state.drafts.c2 === "Confermo");
		await openTalk(page, "Visita al cantiere");
		await has(page, "Il messaggio non è stato salvato sul dispositivo.");
		expect(await field(page)).toBe("Confermo");
		await page.done();
	}, 30_000);

	test("a message that is not kept comes back, under what was written meanwhile", async () => {
		const page = await open({ state: world(), slow: { say: 1000 }, fails: { say: "storage" } });
		await openTalk(page, "Visita al cantiere");
		await page.type("textarea", "Prima");
		await page.keyboard.press("Enter");
		// Gone at the press, before the core has answered.
		expect(await field(page)).toBe("");
		await page.type("textarea", "Seconda");
		await page.waitForFunction(() => document.querySelector("textarea")?.value === "Seconda\nPrima");
		expect(await page.evaluate(() => window.core.state.drafts.c2)).toBe("Seconda\nPrima");
		await page.done();
	}, 30_000);

	test("a send that is on its way does not take what is written meanwhile, and is not made twice", async () => {
		const page = await open({ state: world(), slow: { say: 1500 } });
		await openTalk(page, "Visita al cantiere");
		await page.type("textarea", "Prima");
		await page.keyboard.press("Enter");
		await openTalk(page, "Catalogo di primavera");
		await openTalk(page, "Visita al cantiere");
		await page.focus("textarea");
		await page.keyboard.press("Enter");
		await page.type("textarea", "Seconda");
		await sleep(2000);
		expect(await field(page)).toBe("Seconda");
		expect((await calls(page, "say")).map((args) => args.text)).toEqual(["Prima"]);
		expect(await page.evaluate(() => window.core.state.drafts.c2)).toBe("Seconda");
		await page.done();
	}, 30_000);
});

test("only messages that reached the server are counted as sent", async () => {
	const page = await open({ state: { connection: "offline" } });
	await page.type("textarea", "Uno");
	await page.keyboard.press("Enter");
	// In the conversation, not only in the list: before that the field is still the one that started it.
	await page.waitForSelector('[data-how="waiting"]');
	await page.type("textarea", "Due");
	await page.keyboard.press("Enter");
	await page.waitForFunction(() => document.querySelectorAll('[data-how="waiting"]').length === 2);
	await page.evaluate(() =>
		([...document.querySelectorAll('main button[aria-label="Annulla"]')].at(-1) as HTMLElement).click(),
	);
	await page.waitForFunction(() => document.querySelectorAll('[data-how="waiting"]').length === 1);
	await page.evaluate(() => {
		window.core.connection("online");
		window.core.sendAll();
	});
	await has(page, "Connesso. Inviato 1 messaggio in attesa.");
	await page.done();
}, 30_000);

test("an address with a name or a password in it is not a link", async () => {
	const text =
		"[uno](https://www.example.com%2Faccesso@evil.example/x) [due](https://luca:x@example.com) https://a@example.com/ [tre](mailto:luca@example.com)";
	const page = await open({ state: world({ messages: { c2: [theirs("m1", text)] } }) });
	await openTalk(page, "Visita al cantiere");
	await page.waitForSelector('[data-message="m1"] a');
	expect(await page.$$eval('[data-message="m1"] a', (all) => all.map((a) => a.getAttribute("href")))).toEqual([
		"mailto:luca@example.com",
	]);
	await page.done();
}, 30_000);

test("a link written before its address arrives becomes a link when it does", async () => {
	const page = await open();
	await openTalk(page, "Visita al cantiere");
	await page.evaluate((m) => window.core.add("c2", m), theirs("m9", "Ecco [la scheda][s].", "writing"));
	await has(page, "[la scheda][s]");
	await page.evaluate(() => window.core.grow("c2", "m9", "\n\n[s]: https://example.com/s"));
	await page.waitForSelector('[data-message="m9"] a[href="https://example.com/s"]');
	await page.done();
}, 30_000);

test("back with an address on show closes the question, not the conversation", async () => {
	const page = await open({ state: world() }, { width: 390 });
	await openTalk(page, "Catalogo di primavera");
	await press(page, "la scheda", "a");
	await page.waitForSelector("dialog[open]");
	await page.goBack();
	await page.waitForFunction(() => !document.querySelector("dialog[open]"));
	expect(await page.$eval("h1", (h) => h.textContent)).toBe("Catalogo di primavera");
	// Closed by its button it leaves no step behind: one back still leaves the conversation.
	await press(page, "la scheda", "a");
	await press(page, "Annulla", "dialog button");
	await page.waitForFunction(() => !document.querySelector("dialog[open]"));
	await press(page, "la scheda", "a");
	await press(page, "Apri", "dialog button");
	await page.waitForFunction(() => !document.querySelector("dialog[open]"));
	expect(await calls(page, "open_link")).toHaveLength(1);
	await sleep(200);
	await page.goBack();
	await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Vera");
	await page.done();
}, 30_000);

test.each([
	["done", "Risposta completata"],
	["stopped", "Risposta fermata"],
	["failed", "Risposta non riuscita"],
])(
	"an answer that ends %s is told as such, also with a message waiting after it",
	async (how, sentence) => {
		const page = await open({ state: world({ connection: "offline" }) });
		await openTalk(page, "Visita al cantiere");
		await page.evaluate((m) => window.core.add("c2", m), theirs("m9", "Controllo", "writing"));
		await page.waitForSelector('[data-message="m9"]');
		await page.evaluate((m) => window.core.add("c2", m), mine("m10", "Aspetta", "waiting"));
		await page.waitForSelector('[data-message="m10"]');
		await page.evaluate((how) => window.core.put("c2", "m9", { state: { over: how } }), how);
		await announced(page, sentence);
		await page.done();
	},
	30_000,
);

describe("what appears by itself is told to a screen reader", () => {
	test("a text that is too long", async () => {
		const page = await open({ state: world(), longest: 4 });
		await openTalk(page, "Visita al cantiere");
		await page.type("textarea", "abcdef");
		// Said when it appears, not again at each key after it.
		await announced(page, "Troppo lungo: togli almeno 1 carattere per inviarlo.");
		await page.done();
	}, 30_000);

	test("messages being fetched", async () => {
		const page = await open({
			state: world({ conversations: [{ ...talk("c3", "Lunga"), behind: true }], messages: { c3: [] } }),
		});
		await openTalk(page, "Lunga");
		await announced(page, "Sto recuperando i messaggi…");
		await page.done();
	}, 30_000);
});

test("a conversation that cannot be read says so", async () => {
	const page = await open({ state: world(), unreadable: true });
	await openTalk(page, "Visita al cantiere");
	await has(page, "non si può leggere dalla copia sul dispositivo");
	await page.done();
}, 30_000);

describe("a second look", () => {
	test("what was begun in a conversation that was not started comes back with it", async () => {
		const conversation = "c7";
		const page = await open({
			state: world({
				drafts: { c7: "e le maniglie nere" },
				returned: [
					{
						asked: { kind: "conversation", conversation },
						conversation,
						text: "Preventivo cucina",
						why: "not_allowed",
					},
					{
						asked: { kind: "message", conversation, message: "r2" },
						conversation,
						text: "Preventivo cucina per Giulia Conti",
						why: "not_allowed",
					},
				],
			}),
		});
		await press(page, "Scrivi di nuovo");
		await page.waitForFunction(
			() => document.querySelector("textarea")?.value === "Preventivo cucina per Giulia Conti\ne le maniglie nere",
		);
		await page.done();
	}, 30_000);

	test("a note that changes is told again", async () => {
		const page = await open({ state: world(), longest: 20, fails: { say: "storage" } });
		await openTalk(page, "Visita al cantiere");
		await page.type("textarea", "a".repeat(19));
		await announced(page, "Vicino alla lunghezza massima di un messaggio.");
		await page.keyboard.press("Enter");
		await announced(page, "Il messaggio non è stato salvato sul dispositivo. Riprova.");
		await page.done();
	}, 30_000);

	test("back in the header works after the app is loaded again with an address on show", async () => {
		const page = await open({ state: world() }, { width: 390 });
		await openTalk(page, "Catalogo di primavera");
		await press(page, "la scheda", "a");
		await page.waitForSelector("dialog[open]");
		await page.reload({ waitUntil: "networkidle0" });
		await page.waitForSelector('[data-message="m2"]');
		await press(page, "Indietro");
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Vera");
		await page.done();
	}, 30_000);

	test("lists inside lists too deep are shown as written, with nothing logged", async () => {
		const deep = `${"- ".repeat(600)}in fondo`;
		const page = await open({ state: world({ messages: { c2: [theirs("m1", deep)] } }) });
		await openTalk(page, "Visita al cantiere");
		await has(page, "Questo messaggio è troppo complesso da formattare");
		await page.done();
	}, 30_000);

	test("the screen of a new conversation asks once, in its field", async () => {
		const page = await open();
		expect(await page.$eval("textarea", (e) => e.placeholder)).toBe("Cosa posso fare per te?");
		expect((await text(page)).split("Cosa posso fare per te?")).toHaveLength(1);
		await page.done();
	}, 30_000);
});

// ---- The frame: an agent's chat, its jobs beside it, Today.

const framed = () => {
	const agent = { id: "a1", name: "Elia", look: { colour: "coral", character: "pebble" }, space: null };
	return world({
		team: { agents: [agent], computers: [] },
		conversations: [
			{ ...talk("c2", "Sito dello studio"), agent: "a1" },
			{ ...talk("c1", "", NOW - 90_000_000), agent: "a1", chat: true },
		],
	});
};

describe("the frame", () => {
	test("opens an agent's chat from the top, lists the others as jobs, and starts a new one", async () => {
		const page = await open({ state: framed() });
		const jobs = () => page.$$eval("[data-list] li", (all) => all.map((row) => row.textContent));
		expect(await jobs()).toEqual([expect.stringContaining("Sito dello studio")]);
		// Command on a Mac, where Option writes characters.
		const held = (await page.evaluate(() => navigator.platform.startsWith("Mac"))) ? "Meta" : "Alt";
		await page.keyboard.down(held);
		await page.keyboard.press("Digit1");
		await page.keyboard.up(held);
		await page.waitForFunction(() => document.querySelector("main")?.dataset.talk === "c1");
		expect(await page.$eval('header [data-agent="a1"]', (e) => e.getAttribute("aria-current"))).toBe("page");
		// A job of the same agent, from the list: Alt and N.
		await page.keyboard.down(held);
		await page.keyboard.press("KeyN");
		await page.keyboard.up(held);
		await page.waitForSelector('main textarea[placeholder="Che lavoro vuoi dare?"]');
		await page.type("textarea", "Orari di gennaio");
		await page.keyboard.press("Enter");
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Orari di gennaio");
		expect((await calls(page, "start_with"))[0]).toMatchObject({
			agent: "a1",
			title: "Orari di gennaio",
			origin: "c1",
		});
		await page.keyboard.down(held);
		await page.keyboard.press("Digit0");
		await page.keyboard.up(held);
		await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Vera");
		await page.done();
	}, 30_000);

	test("has the chooser and the jobs behind a button on a phone, and back closes them", async () => {
		const page = await open({ state: framed() }, { width: 390 });
		await page.focus('header button[aria-haspopup="dialog"]');
		await page.keyboard.press("Enter");
		await page.waitForSelector("dialog[open]");
		await press(page, "EliaPronto", "dialog button");
		await page.waitForFunction(() => document.querySelector("main")?.dataset.talk === "c1");
		await press(page, "Lavori", "header button");
		await page.waitForFunction(() => (document.querySelector("[data-list]") as HTMLElement).offsetParent);
		await page.goBack();
		await page.waitForFunction(() => !(document.querySelector("[data-list]") as HTMLElement).offsetParent);
		expect(await page.$eval("main", (e) => e.dataset.talk)).toBe("c1");
		await page.done();
	}, 30_000);
});
