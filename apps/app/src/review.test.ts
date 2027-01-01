// @vitest-environment node
// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* What must never happen to a person who answers an agent: a yes to what they have not seen, a press that lands on
   another card, a card that stays dead, words lost. */
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "puppeteer-core";
import { expect, test } from "vitest";
import {
	atWork,
	beside,
	calls,
	did,
	has,
	mine,
	NOW,
	open,
	openTalk,
	permission,
	press,
	question,
	type Seeded,
	scroller,
	serveApp,
	step,
	talk,
	text,
	working,
} from "../test/harness";

serveApp();

const catalogue = async (seed: Seeded, width = 390, height = 700) => {
	const page = await open(seed, { width, height });
	await openTalk(page, "Catalogo di primavera");
	return page;
};
const random = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const yesOf = (request: string) => `[data-request="${request}"] footer button:last-of-type`;
/** Long enough on the screen to be pressed. */
const rest = () => sleep(700);
const decided = (page: Page) => calls(page, "decide");

const LONG = JSON.stringify({ command: `rm -rf ~/catalogo && ${"echo riga di riempimento; ".repeat(400)}true` });

test("a long call starts at its top, and takes a yes only after every part of it was on the screen", async () => {
	const whole = await catalogue({ state: atWork([permission("m2", "r1", { input: LONG })], working()) });
	await whole.waitForSelector(yesOf("r1"));
	await rest();
	// It starts where it begins.
	const top = await whole.evaluate((scroller) => {
		const view = document.querySelector(scroller) as HTMLElement;
		const card = document.querySelector("[data-request]") as HTMLElement;
		return card.getBoundingClientRect().top - view.getBoundingClientRect().top;
	}, scroller);
	expect(top).toBeGreaterThanOrEqual(-1);
	await whole.done();

	for (let seed = 1; seed <= 6; seed++) {
		const chance = random(seed);
		const page = await catalogue({ state: atWork([permission("m2", "r1", { input: LONG })], working()) });
		await page.waitForSelector(yesOf("r1"));
		/* What the test itself saw inside the view, whatever the page believes. */
		const seen: [number, number][] = [];
		let height = 0;
		const look = async () => {
			const found = await page.evaluate((scroller) => {
				const view = (document.querySelector(scroller) as HTMLElement).getBoundingClientRect();
				const call = (document.querySelector("[data-request] [data-call]") as HTMLElement).getBoundingClientRect();
				return {
					from: Math.max(view.top, call.top) - call.top,
					to: Math.min(view.bottom, call.bottom) - call.top,
					height: call.height,
				};
			}, scroller);
			height = found.height;
			if (found.to > found.from) seen.push([found.from, found.to]);
		};
		const covered = () => {
			let reach = 0;
			for (const [from, to] of [...seen].sort((a, b) => a[0] - b[0])) {
				if (from > reach + 2) break;
				reach = Math.max(reach, to);
			}
			return reach >= height - 60;
		};
		await rest();
		await look();
		for (let i = 0; i < 25 && (await decided(page)).length === 0; i++) {
			// A person scrolls by less than a screen, by a screen, or throws it to an end.
			const how = chance();
			const by = how < 0.5 ? 250 : how < 0.7 ? 900 : how < 0.85 ? -400 : 100_000;
			await page.$eval(scroller, (e, by) => e.scrollBy(0, by), by);
			await rest();
			await look();
			if (chance() < 0.6) {
				await page.$eval(yesOf("r1"), (e) => (e as HTMLElement).click());
				await sleep(50);
				if ((await decided(page)).length) expect(covered(), `seed ${seed}: yes to a call not all seen`).toBe(true);
			}
		}
		// Read from its top to its end, it can be allowed.
		await page.evaluate(async (scroller) => {
			const view = document.querySelector(scroller) as HTMLElement;
			view.scrollTop = 0;
			while (view.scrollTop + view.clientHeight < view.scrollHeight - 1) {
				view.scrollBy(0, view.clientHeight / 2);
				await new Promise((resolve) => setTimeout(resolve, 60));
			}
		}, scroller);
		await rest();
		if ((await decided(page)).length === 0) await page.click(yesOf("r1"));
		await page.waitForFunction(() => window.core.calls.some(([name]) => name === "decide"));
		await page.done();
	}
}, 240_000);

test("no press reaches a card the finger did not aim at, while cards come and go", async () => {
	for (let seed = 1; seed <= 5; seed++) {
		const chance = random(seed);
		const page = await catalogue({ state: atWork([], working()) }, 390, 844);
		await (await page.createCDPSession()).send("Emulation.setCPUThrottlingRate", { rate: 6 });
		let next = 0;
		let open: string[] = [];
		const cards = async () => {
			const work = open.map((id) => ({
				...permission("m2", id, { input: `{"command":"echo ${id}"}`, for_session: true }),
			}));
			await page.evaluate((work, standing) => window.core.work("c1", work, standing), work, working());
		};
		/* Where each decision button was, and when. */
		await page.evaluate(() => {
			const log: { at: number; all: { request: string; box: number[] }[] }[] = [];
			Object.assign(window, { log });
			const sample = () => {
				log.push({
					at: performance.now(),
					all: [...document.querySelectorAll("[data-request] footer button")].map((button) => {
						const b = button.getBoundingClientRect();
						return {
							request: (button.closest("[data-request]") as HTMLElement).dataset.request as string,
							box: [b.left, b.top, b.right, b.bottom],
						};
					}),
				});
				requestAnimationFrame(sample);
			};
			sample();
		});
		for (let i = 0; i < 25; i++) {
			const how = chance();
			if (how < 0.3 || open.length === 0) {
				open.push(`r${++next}`);
				await cards();
			} else if (how < 0.45) {
				open.splice(Math.floor(chance() * open.length), 1);
				await cards();
			}
			await sleep(chance() * 900);
			const buttons = await page.$$eval("[data-request] footer button", (all) =>
				all.map((button) => {
					const b = button.getBoundingClientRect();
					return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
				}),
			);
			const target = buttons.filter((b) => b.y > 60 && b.y < 780)[Math.floor(chance() * 3)];
			if (!target) continue;
			// Now and then something goes away between the aim and the press.
			if (chance() < 0.4 && open.length > 1) {
				open.shift();
				await cards();
				await sleep(chance() * 120);
			}
			const before = (await decided(page)).length;
			await page.mouse.click(target.x, target.y);
			await sleep(100);
			const after = await decided(page);
			if (after.length === before) continue;
			const pressed = after.at(-1)?.request as string;
			// What was under that point while the finger was coming down.
			const aimed = await page.evaluate(
				(x, y) => {
					const log = (window as unknown as { log: { at: number; all: { request: string; box: number[] }[] }[] }).log;
					const then = performance.now() - 450;
					const frame = log.findLast((one) => one.at <= then);
					return frame?.all.find(({ box: [l = 0, t = 0, r = 0, b = 0] }) => x >= l && x <= r && y >= t && y <= b)
						?.request;
				},
				target.x,
				target.y,
			);
			expect(aimed, `seed ${seed}, press ${i}`).toBe(pressed);
			open = open.filter((id) => id !== pressed);
			await cards();
		}
		await page.done();
	}
}, 240_000);

test("a colleague is not offered what only the one who gave the work may do", async () => {
	const page = await catalogue({
		state: atWork(
			[permission("m2", "r1"), question("m2", "r2")],
			working({ behind: [{ id: "b1", kind: "bash", label: "sleep 300", since: NOW, wakes: false }] }),
			{
				conversations: [{ ...talk("c1", "Catalogo di primavera"), agent: "a1", yours: false }],
			},
		),
	});
	await has(page, "Decide chi ha avviato il lavoro.");
	// Nothing tells them to come and answer: it is not theirs to answer.
	await sleep(600);
	expect(await page.evaluate(() => document.body.textContent)).not.toContain("L'agente aspetta");
	expect(await page.$('button[aria-label^="Ferma"]')).toBeNull();
	expect(await page.$$("[data-request] footer button")).toEqual([]);
	expect(await page.$('button[aria-label="Ferma il lavoro"]')).toBeNull();
	await page.done();
}, 30_000);

test("a card refused twice can still be answered", async () => {
	// The same card all along: one that is drawn anew starts clean by itself.
	const ask = permission("m2", "r1");
	const page = await catalogue({ state: atWork([ask]) });
	const refuse = (action: string) =>
		page.evaluate(
			(work, standing) => window.core.work("c1", work, standing),
			[ask],
			beside({
				refused: [
					{ send: { do: "decide", conversation: "c1", action, request: "r1", decision: "allow" }, why: "not_allowed" },
				],
			}),
		);
	await page.waitForSelector(yesOf("r1"));
	await rest();
	await page.click(yesOf("r1"));
	await refuse("x1");
	await rest();
	await page.click(yesOf("r1"));
	await refuse("x1");
	await rest();
	await page.click(yesOf("r1"));
	await sleep(100);
	expect(await decided(page)).toHaveLength(3);
	await page.done();
}, 30_000);

test("a step that waits for a yes is not said to run, nor one on a computer that is off", async () => {
	const ask = permission("m2", "r1", { step: "s1" });
	const page = await catalogue({ state: atWork([step("m2", "s1", null, null), ask], working()) });
	await has(page, "Aspetta il tuo sì: Esegue un comando");
	expect(await text(page)).not.toContain("In corso");
	await page.evaluate(
		(work, standing) => window.core.work("c1", work, standing),
		[step("m2", "s2", null, null)],
		beside({
			now: {
				computer: { id: "k1", name: "Portatile", on: false, since: NOW, missing: null },
				without: null,
				working: false,
				doing: null,
				helpers: [],
			},
		}),
	);
	await has(page, "Fermo a metà: Esegue un comando");
	expect(await text(page)).not.toContain("In corso");
	await page.evaluate((work) => window.core.work("c1", work), [step("m2", "s3", null, true)]);
	await has(page, "Ha eseguito un comando");
	await page.done();
}, 30_000);

test("losing the line does not turn words that were to wait into a correction", async () => {
	const page = await catalogue({ state: atWork([], working()) });
	await press(page, "Quando finisce", "label");
	await page.evaluate(
		(standing) => {
			window.core.connection("offline");
			window.core.work("c1", [], standing);
		},
		beside({ now: null }),
	);
	await sleep(200);
	await page.type("textarea", "Poi il listino");
	await page.keyboard.press("Enter");
	await page.waitForFunction(() => window.core.calls.some(([name]) => name === "queue" || name === "say"));
	expect(await calls(page, "say")).toEqual([]);
	await page.done();
}, 30_000);

test("holding the stop keys, or pressing twice, stops once", async () => {
	// The core has not answered yet: nothing on the screen says that the stop is on its way.
	const page = await catalogue({ state: atWork([], working()), silent: ["stop"] });
	await page.focus("textarea");
	await page.keyboard.down("Control");
	await page.keyboard.down(".");
	await page.keyboard.down(".");
	await page.keyboard.up(".");
	await page.keyboard.up("Control");
	await page.click('button[aria-label="Ferma il lavoro"]');
	await sleep(200);
	expect(await calls(page, "stop")).toHaveLength(1);
	await page.done();
}, 30_000);

test("an answer of one's own is kept, past an option and past leaving the conversation", async () => {
	const page = await catalogue({ state: atWork([question("m2", "r2")]) });
	await page.type("[data-request] input[name^=other]", "Il 5 marzo");
	await press(page, "Il 19 marzoconsigliata", "label").catch(() => {});
	await page.$eval('[data-request] input[type="radio"]', (e) => (e as HTMLElement).click());
	await page.click('button[aria-label="Indietro"]');
	await openTalk(page, "Catalogo di primavera");
	expect(await page.$eval("[data-request] input[name^=other]", (e) => (e as HTMLInputElement).value)).toBe(
		"Il 5 marzo",
	);
	await page.done();
}, 30_000);

test("what a card says is heard, and the focus stays with it when it closes", async () => {
	const page = await catalogue({ state: atWork([permission("m2", "r1")]) });
	await page.waitForSelector(yesOf("r1"));
	// The region is there before anything is said in it.
	expect(await page.$eval('[data-request] [role="status"]', (e) => getComputedStyle(e).display)).not.toBe("none");
	await page.focus(yesOf("r1"));
	await page.evaluate(
		(work) => window.core.work("c1", work),
		[{ ...permission("m2", "r1"), closed: { how: { kind: "decided", decision: "allow" }, by: null, at: NOW } }],
	);
	await sleep(200);
	expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("SUMMARY");
	await page.done();
}, 30_000);

test("the way to a waiting card leads to it, and to no button", async () => {
	const many = Array.from({ length: 30 }, (_, i) => mine(`n${i}`, `Riga ${i}`));
	const page = await catalogue({
		state: atWork([permission("m1", "r1"), permission("n29", "r9")], working(), {
			messages: { c1: [mine("m1", "Prima"), ...many] },
		}),
	});
	await page.$eval(scroller, (e) => {
		e.scrollTop = e.scrollHeight;
	});
	await has(page, "L'agente aspetta una tua risposta.");
	await rest();
	await press(page, "Vai");
	await sleep(300);
	expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe("BUTTON");
	await page.done();
}, 30_000);

test("a refused stop is not later said to have found nothing to stop", async () => {
	const page = await catalogue({ state: atWork([], working()) });
	await page.click('button[aria-label="Ferma il lavoro"]');
	await page.evaluate(
		(standing) => window.core.work("c1", [], standing),
		working({ refused: [{ send: { do: "stop", conversation: "c1", action: "x1", after: 0 }, why: "not_allowed" }] }),
	);
	await sleep(200);
	await page.evaluate(
		(work, standing) => window.core.work("c1", work, standing),
		[did("m2", { did: "turn", ending: "done", error: null, model: null, usage: { cost_micros: 0 }, paid: null })],
		beside(),
	);
	await sleep(300);
	expect(await text(page)).not.toContain("Il lavoro era già finito");
	await page.done();
}, 30_000);

test("the end is followed again once a long card that stopped it is answered", async () => {
	const ask = permission("m2", "r1", { input: LONG });
	const page = await catalogue({ state: atWork([ask], working()) });
	await page.waitForSelector(yesOf("r1"));
	await rest();
	await page.evaluate(
		(work) => window.core.work("c1", work),
		[{ ...ask, closed: { how: { kind: "decided", decision: "deny" }, by: null, at: NOW } }],
	);
	await sleep(300);
	expect(await page.$eval(scroller, (e) => e.hasAttribute("data-at-end"))).toBe(true);
	await page.done();
}, 30_000);
