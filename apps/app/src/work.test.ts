// @vitest-environment node
// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* What the person does about an agent's work, in the built app: permissions and questions, writing while it works,
   stopping, and a conversation of ten thousand steps. */
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "puppeteer-core";
import { expect, test } from "vitest";
import {
	announced,
	atWork,
	beside,
	calls,
	did,
	distance,
	ELIA,
	field,
	frames,
	has,
	mine,
	NOW,
	open,
	openTalk,
	PORTATILE,
	permission,
	press,
	question,
	type Seeded,
	scroller,
	serveApp,
	step,
	text,
	theirs,
	working,
} from "../test/harness";

serveApp();

const catalogue = async (seed: Seeded, width = 1280) => {
	const page = await open(seed, { width });
	await openTalk(page, "Catalogo di primavera");
	return page;
};
const focused = (page: Page) =>
	page.evaluate(() => {
		const e = document.activeElement as HTMLElement;
		return (e.getAttribute("aria-label") ?? e.closest("label")?.textContent ?? e.textContent ?? "").trim();
	});
/** Tabs until the element with this name has the focus: what the keyboard alone can reach. */
async function tabTo(page: Page, name: string) {
	for (let i = 0; i < 40; i++) {
		await page.keyboard.press("Tab");
		if ((await focused(page)) === name) return;
	}
	throw new Error(`Tab never reaches ${name}`);
}

test("a permission is answered once, with the keyboard, and says that the answer is on its way", async () => {
	const page = await catalogue({ state: atWork([permission("m2", "r1")]) });
	await announced(page, "L'agente aspetta una tua risposta.");
	await has(page, "Elia vuole eseguire un comando");
	await has(page, "Sul computer Portatile");
	await has(page, "pnpm publish --filter catalogo");
	await page.focus("textarea");
	// The call comes before its buttons, for whoever reads in order.
	const order = await page.evaluate(() => {
		const call = document.querySelector("[data-request] [data-call]") as Node;
		const yes = document.querySelector("[data-request] footer button:last-of-type") as Node;
		return call.compareDocumentPosition(yes) & Node.DOCUMENT_POSITION_FOLLOWING;
	});
	expect(order).toBeTruthy();
	await page.$eval("[data-request] footer button:last-of-type", (e) => (e as HTMLElement).focus());
	await page.keyboard.press("Enter");
	await page.keyboard.press("Enter");
	await has(page, "Invio della risposta…");
	expect(await calls(page, "decide")).toEqual([{ conversation: "c1", request: "r1", decision: "allow" }]);
	await page.done();
}, 30_000);

test("an answer with no line says that it is waiting", async () => {
	const page = await catalogue({ state: atWork([permission("m2", "r1")], beside(), { connection: "offline" }) }, 390);
	await page.waitForSelector("[data-request] footer button");
	// A card takes a press once it has been still.
	await sleep(700);
	await press(page, "Non eseguire");
	await has(page, "La risposta parte quando torna la connessione.");
	await page.done();
}, 30_000);

test("a call that is cut takes no yes until the whole was opened and seen", async () => {
	const whole = `{"command":"rm -rf build && echo ${"x".repeat(3000)} && pnpm publish --access public"}`;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(whole));
	const cut = Buffer.from(digest).toString("hex");
	const page = await catalogue(
		{
			state: atWork(
				[step("m2", "s1", "Pubblica", null), permission("m2", "r1", { input: '{"command":"rm', cut, step: "s1" })],
				working(),
				{
					details: { s1: { input: whole, output: null } },
				},
			),
		},
		390,
	);
	await has(page, "Qui c'è solo una parte della chiamata.");
	const yes = "[data-request] footer button:last-of-type";
	await page.$eval(yes, (e) => (e as HTMLElement).click());
	expect(await calls(page, "decide")).toEqual([]);
	await press(page, "Mostra tutto");
	await has(page, "--access public");
	// Read from its start to its end, half a screen at a time.
	await page.$eval(scroller, async (view) => {
		// Twice over: on a loaded machine a picture may be late for one of the places.
		for (let pass = 0; pass < 2; pass++) {
			view.scrollTop = 0;
			while (view.scrollTop + view.clientHeight < view.scrollHeight - 1) {
				view.scrollBy(0, view.clientHeight / 3);
				await new Promise((resolve) => setTimeout(resolve, 80));
			}
		}
	});
	await page.waitForFunction((yes) => !document.querySelector(yes)?.hasAttribute("aria-disabled"), {}, yes);
	await sleep(700);
	await page.click(yes);
	await page.waitForFunction(() => window.core.calls.some(([name]) => name === "decide"));
	await page.done();
}, 30_000);

test("a question has the advised answer chosen, and takes another or one's own", async () => {
	const page = await catalogue({ state: atWork([question("m2", "r2")]) });
	await has(page, "consigliata. È un lunedì e Sara Riva lo aspetta");
	await page.focus("[data-request] input:checked");
	await page.keyboard.press("ArrowDown");
	await tabTo(page, "Conferma");
	await page.keyboard.press("Enter");
	expect(await calls(page, "answer")).toEqual([
		{ conversation: "c1", request: "r2", answers: [{ id: "q1", chosen: ["Il 19 marzo"], other: null }] },
	]);
	await page.done();
}, 30_000);

test("an answer given elsewhere closes the card and says where and when", async () => {
	const page = await catalogue({ state: atWork([question("m2", "r2")]) });
	await page.evaluate(
		(work) => window.core.work("c1", work),
		[
			did("m2", {
				did: "request",
				request: "r2",
				ask: { kind: "question", questions: [] },
				closed: { how: { kind: "answered", answers: [] }, by: { account: "luca", device: "Telefono" }, at: NOW },
			}),
		],
	);
	await page.waitForFunction(() => /Risposta inviata da Telefono, \d\d:\d\d/.test(document.body.innerText));
	expect(await page.$("[data-request] footer")).toBeNull();
	await page.done();
}, 30_000);

test("writing corrects the work, or waits its turn, and the queued words can go now or be taken back", async () => {
	const page = await catalogue({ state: atWork([], working()) });
	await page.type("textarea", "Usa le foto nuove");
	await page.keyboard.press("Enter");
	await page.waitForFunction(() => window.core.calls.some(([name]) => name === "say"));
	await press(page, "Quando finisce");
	await page.type("textarea", "Poi il listino");
	await page.keyboard.press("Enter");
	await has(page, "In coda: parte quando l'agente ha finito");
	await press(page, "Invia ora");
	await has(page, "Richiesta in invio…");
	expect((await calls(page, "queue")).map((call) => call.text)).toEqual(["Poi il listino"]);
	expect(await calls(page, "send_now")).toHaveLength(1);
	await page.done();
}, 30_000);

test("what is taken back goes back to the field and is asked of the server", async () => {
	const page = await catalogue({
		state: atWork([], beside({ pending: [{ message: "m1", later: true, held: false }] })),
	});
	await press(page, "Ritira");
	await page.waitForFunction(() => window.core.calls.some(([name]) => name === "take_back"));
	expect(await field(page)).toBe("Prepara il catalogo");
	await page.done();
}, 30_000);

test("stop is one press or one key, and says when there was nothing left to stop", async () => {
	const page = await catalogue({ state: atWork([], working()) });
	await page.focus("textarea");
	await page.keyboard.down("Control");
	await page.keyboard.press(".");
	await page.keyboard.up("Control");
	await page.waitForFunction(() => window.core.calls.some(([name]) => name === "stop"));
	await page.evaluate(
		(work, standing) => window.core.work("c1", work, standing),
		[did("m2", { did: "turn", ending: "done", error: null, model: null, usage: { cost_micros: 0 }, paid: null })],
		beside(),
	);
	await has(page, "Il lavoro era già finito");
	await page.done();
}, 30_000);

test("stop is a button on a phone, and a refused request says why", async () => {
	const page = await catalogue({ state: atWork([], working()) }, 390);
	await page.click('button[aria-label="Ferma il lavoro"]');
	await page.waitForFunction(() => window.core.calls.some(([name]) => name === "stop"));
	await page.evaluate(
		(standing) => window.core.work("c1", [], standing),
		working({ refused: [{ send: { do: "stop", conversation: "c1", action: "x9", after: 0 }, why: "not_allowed" }] }),
	);
	await has(page, "Il lavoro non si è potuto fermare. Non hai il permesso.");
	await press(page, "Chiudi avviso");
	await page.waitForFunction(() => window.core.calls.some(([name]) => name === "dismiss"));
	await page.done();
}, 30_000);

test("what runs behind stays after the work is done, and can be stopped", async () => {
	const page = await catalogue({
		state: atWork(
			[],
			beside({ behind: [{ id: "b1", kind: "bash", label: "pnpm dev --port 4321", since: NOW, wakes: false }] }),
		),
	});
	await has(page, "Resta acceso anche a lavoro finito.");
	await page.click('button[aria-label="Ferma: pnpm dev --port 4321"]');
	expect(await calls(page, "stop_running")).toEqual([{ conversation: "c1", running: "b1" }]);
	await page.done();
}, 30_000);

test("steps fold into one line with the failure in it, and open to what each did", async () => {
	const page = await catalogue({
		state: atWork(
			[step("m2", "s1", "Legge le pagine", true), step("m2", "s2", "Esegue le prove", false, true)],
			beside(),
			{
				details: { s2: { input: "l'intero comando", output: "tutto il risultato" } },
			},
		),
	});
	await has(page, "2 passaggi, 1 non riuscito. Non riuscito: Esegue le prove");
	expect(await text(page)).not.toContain("12 passed");
	await page.click("[data-failed] > button");
	await page.click('[data-state="failed"]');
	await has(page, "1 failed");
	await press(page, "Mostra tutto");
	await has(page, "tutto il risultato");
	await page.done();
}, 30_000);

test("what is missing for the work to go on is said in one sentence", async () => {
	const page = await catalogue({ state: atWork([]) });
	await page.waitForSelector('header button[aria-label="Elia, Al lavoro"]');
	const now = (computer: object | null, without: string | null = null) => ({
		computer,
		without,
		working: false,
		doing: null,
		helpers: [],
	});
	const says = async (said: string, standing: object, team?: object) => {
		await page.evaluate(
			(standing, team) => {
				if (team) window.core.team(team);
				window.core.work("c1", [], standing);
			},
			standing,
			team,
		);
		await has(page, said);
	};
	await says("Elia non è autorizzato a lavorare in questo spazio", beside({ now: now(null, "limited") }));
	await says("Il prossimo messaggio va a un altro.", beside({ now: now(null, "removed") }));
	const alone = { agents: [ELIA], computers: [] };
	await says("Non hai ancora un computer collegato", beside({ now: now(null, "none_yet") }), alone);
	await says("è stato rimosso. Collegane un altro", beside({ now: now(null, "removed") }), alone);
	await says("Portatile è spento dal", beside({ now: now({ ...PORTATILE, on: false, since: 0 }) }));
	await page.done();
}, 30_000);

test("the end is kept when a line goes away for a moment, as the system moves the text by itself", async () => {
	const messages = Array.from({ length: 30 }, (_, i) => mine(`m${i}`, `Riga ${i}`));
	const page = await catalogue({ state: atWork([], beside(), { messages: { c1: messages } }) }, 390);
	await frames(page);
	// One message goes and comes back in the same moment, with the layout read in between.
	await page.evaluate(() => {
		const row = [...document.querySelectorAll<HTMLElement>("[data-message]")].at(-1) as HTMLElement;
		const beside = row.parentElement as HTMLElement;
		row.remove();
		void (document.querySelector("main section") as HTMLElement).scrollTop;
		beside.append(row);
	});
	await frames(page, 6);
	expect(await distance(page)).toBeLessThan(8);
	expect(await page.$('button[aria-label="Vai alla fine"]')).toBeNull();
	await page.done();
}, 30_000);

test("a conversation of ten thousand steps draws only a few of them", async () => {
	const messages = Array.from({ length: 600 }, (_, i) =>
		i % 2 ? theirs(`t${i}`, `Passo ${i}`) : mine(`t${i}`, `Continua ${i}`),
	);
	const work = messages.flatMap((message, at) =>
		// Most in one turn, as a long job has them, and the rest spread.
		Array.from({ length: at === 599 ? 4000 : 10 }, (_, i) => step(message.id, `s${at}-${i}`, null, true)),
	);
	const page = await open({ state: atWork(work, working(), { messages: { c1: messages } }) });
	await openTalk(page, "Catalogo di primavera");
	await has(page, "4.000 passaggi");
	await frames(page);
	// All of it, and only a line for each turn is in the page.
	await page.waitForFunction(() => document.querySelectorAll("[data-after]").length === 600, { timeout: 20_000 });
	expect(await page.$$eval("main button", (all) => all.length)).toBeLessThan(700);
	expect(await distance(page)).toBeLessThan(8);
	// Opening the largest turn draws a hundred of them.
	await page.$eval('[data-after="t599"] button', (e) => (e as HTMLElement).click());
	await page.waitForFunction(() => document.querySelectorAll('[data-after="t599"] li').length === 100);
	await page.done();
}, 90_000);

test("what an agent waits for is answered on Today, in its own conversation", async () => {
	const page = await open({
		state: atWork([], beside(), {
			work: { c2: [permission("m4", "r9")] },
			standing: { c2: beside() },
		}),
	});
	await has(page, "Una richiesta per te");
	await has(page, "Ada vuole eseguire un comando");
	const yes = "main [data-request] footer button:last-of-type";
	await page.waitForFunction((yes) => !document.querySelector(yes)?.hasAttribute("aria-disabled"), {}, yes);
	// A card takes a press once it has been still.
	await sleep(700);
	await page.click(yes);
	await page.waitForFunction(() => window.core.calls.some(([name]) => name === "decide"));
	expect(await calls(page, "decide")).toEqual([{ conversation: "c2", request: "r9", decision: "allow" }]);
	await page.done();
}, 30_000);
