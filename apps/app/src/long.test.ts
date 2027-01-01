// @vitest-environment node
// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* Very long conversations and messages built to be too much. */
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "puppeteer-core";
import { describe, expect, test } from "vitest";
import {
	distance,
	frames,
	has,
	long,
	mine,
	open,
	openTalk,
	press,
	reading,
	scroller,
	serveApp,
	talk,
	theirs,
	world,
} from "../test/harness";

// As for a person who reads with a screen reader, whose view of the page has its own cost.
serveApp(["--force-renderer-accessibility"]);

describe("a long conversation", () => {
	const state = () => ({ conversations: [talk("c3", "Lunga")], messages: { c3: long(600) } });
	const all = (page: Page, count: number) =>
		page.waitForFunction((count) => document.querySelectorAll("[data-message]").length === count, {}, count);

	test.each([390, 1280])(
		"stays at the end only for who is at the end, at %i px",
		async (width) => {
			const page = await open({ state: state() }, { width });
			await openTalk(page, "Lunga");
			await all(page, 600);
			await frames(page);
			expect(await distance(page)).toBeLessThan(2);

			// At the end: the answer that grows is followed.
			await page.evaluate((m) => window.core.add("c3", m), theirs("w", "Ci sono.", "writing"));
			for (let i = 0; i < 5; i++) {
				await page.evaluate(() => window.core.grow("c3", "w", `\n\n${"Ancora una riga. ".repeat(8)}`));
				await frames(page);
				expect(await distance(page)).toBeLessThan(2);
			}

			// Scrolled up: what is being read does not move, whatever grows below or above.
			await page.hover(scroller);
			await page.mouse.wheel({ deltaY: -3000 });
			await page.waitForFunction((s) => (document.querySelector(s) as Element).scrollTop > 0, {}, scroller);
			await sleep(400);
			const before = await reading(page);
			expect(await distance(page)).toBeGreaterThan(1000);
			await page.evaluate(() => window.core.grow("c3", "w", `\n\n${"Sotto. ".repeat(200)}`));
			await page.evaluate((m) => window.core.add("c3", m), theirs("n1", "Una cosa nuova."));
			await page.evaluate((m) => window.core.add("c3", m), theirs("n2", "E un'altra."));
			await frames(page);
			expect(await reading(page)).toEqual(before);
			// Above what is being read.
			const above = await page.evaluate((id) => {
				const rows = [...document.querySelectorAll<HTMLElement>("[data-message]")];
				return rows[rows.findIndex((r) => r.dataset.message === id) - 2]?.dataset.message as string;
			}, before.id);
			await page.evaluate((id) => window.core.put("c3", id, { text: "Testo lungo. ".repeat(300) }), above);
			await frames(page);
			const after = await reading(page);
			expect(after.id).toBe(before.id);
			expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(2);

			// The way back says how much is new.
			await page.waitForSelector('button[aria-label="2 nuovi messaggi"]');
			await press(page, "2 nuovi messaggi");
			await frames(page);
			expect(await distance(page)).toBeLessThan(2);
			await page.waitForFunction(() => !document.querySelector('button[aria-label*="nuovi messaggi"]'));
			await page.done();
		},
		60_000,
	);

	test("keeps the place where the browser cannot hold it by itself", async () => {
		const page = await open({ state: state() });
		// As on a WebKit with no scroll anchoring.
		await page.addStyleTag({ content: "* { overflow-anchor: none !important; }" });
		await page.evaluate(() => {
			const supports = CSS.supports.bind(CSS);
			CSS.supports = ((property: string, value?: string) =>
				property !== "overflow-anchor" && supports(property, value as string)) as typeof CSS.supports;
		});
		await openTalk(page, "Lunga");
		await all(page, 600);
		await page.hover(scroller);
		await page.mouse.wheel({ deltaY: -3000 });
		await sleep(400);
		const before = await reading(page);
		await page.evaluate((id) => {
			const n = Number(id.slice(1));
			window.core.put("c3", `m${n - 3}`, { text: "Testo lungo. ".repeat(300) });
		}, before.id);
		await frames(page);
		const after = await reading(page);
		expect(after.id).toBe(before.id);
		expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(2);
		await page.done();
	}, 60_000);

	test("goes to what the person just sent", async () => {
		const page = await open({ state: state() });
		await openTalk(page, "Lunga");
		await all(page, 600);
		await page.hover(scroller);
		await page.mouse.wheel({ deltaY: -3000 });
		await page.waitForSelector('button[aria-label="Vai alla fine"]');
		await page.type("textarea", "Fatto");
		await page.keyboard.press("Enter");
		await page.waitForFunction(() => !document.querySelector('button[aria-label="Vai alla fine"]'));
		expect(await distance(page)).toBeLessThan(2);
		await page.done();
	}, 60_000);

	test("is all there to be selected and searched, ten thousand events of it", async () => {
		// Ten thousand events: a message is one, an answer two.
		const messages = long(6000);
		const page = await open({ state: { conversations: [talk("c3", "Lunga")], messages: { c3: messages } } });
		await openTalk(page, "Lunga");
		// The end is there first.
		await has(page, "Riga 5999");
		await page.waitForFunction(() => document.querySelectorAll("[data-message]").length === 6000, {
			timeout: 60_000,
		});
		await frames(page);
		expect(await distance(page)).toBeLessThan(2);
		const found = await page.evaluate(() => {
			const list = document.querySelector("[data-groups]") as Element;
			getSelection()?.selectAllChildren(list);
			const selected = getSelection()?.toString() ?? "";
			getSelection()?.removeAllRanges();
			const find = (window as unknown as { find(text: string): boolean }).find.bind(window);
			return {
				selected: selected.includes("Riga 3:"),
				found: find("Riga 3:"),
				text: list.textContent?.includes("Riga 3:"),
			};
		});
		expect(found).toEqual({ selected: true, found: true, text: true });
		await page.done();
	}, 120_000);
});

describe("a text built to be too much", () => {
	const wide = (n: number) => `${"|a".repeat(n)}|\n${"|-".repeat(n)}|\n${"|x|\n".repeat(n)}`;
	test.each([
		["a table of four million cells", wide(2000)],
		["emphasis that never closes", "**a* ".repeat(13_000)],
		["thousands of links", "[a](https://example.com/x) ".repeat(9000)],
		["lists inside lists", Array.from({ length: 600 }, (_, i) => `${"  ".repeat(i)}- x`).join("\n")],
		["a list of thousands", "- x\n".repeat(20_000)],
	])(
		"is shown as written, with a copy: %s",
		async (_, text) => {
			const page = await open({ state: world({ messages: { c2: [theirs("m1", text), theirs("m2", "Dopo.")] } }) });
			page.setDefaultTimeout(8000);
			await openTalk(page, "Visita al cantiere");
			await has(page, "Dopo.");
			await has(page, "Questo messaggio è troppo complesso da formattare");
			expect(await page.$$eval('[data-message="m1"] *', (all) => all.length)).toBeLessThan(200);
			await press(page, "Copia", '[data-message="m1"] button');
			await has(page, "Copiato");
			expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);
			await page.done();
		},
		60_000,
	);

	test.each([
		["from an agent", theirs("m1", "a".repeat(200_000))],
		["from the person", mine("m1", "a".repeat(200_000))],
		["from an agent, under the length that is drawn", theirs("m1", "a".repeat(90_000))],
		["from an agent, in words still formatted", theirs("m1", `${"a".repeat(3000)} `.repeat(30))],
		["in a link of ninety thousand", theirs("m1", `https://example.com/${"a".repeat(90_000)}`)],
	])(
		"one word of two hundred thousand letters %s does not stop the app",
		async (_, message) => {
			const page = await open({ state: world({ messages: { c2: [message, theirs("m2", "Dopo.")] } }) }, { width: 390 });
			const began = Date.now();
			await openTalk(page, "Visita al cantiere");
			await has(page, "Dopo.");
			expect(Date.now() - began).toBeLessThan(5000);
			// Nothing reaches past the side of the screen, nor past the conversation it is in.
			expect(
				await page.$eval(scroller, (e) => [e.scrollWidth - e.clientWidth, document.documentElement.scrollWidth]),
			).toEqual([0, 390]);
			await page.done();
		},
		60_000,
	);

	test("many lines are selected as they were written, blank ones included", async () => {
		const written = `**a* \n${"riga\n\nriga\n".repeat(300)}${"**a* ".repeat(13_000)}`;
		const page = await open({ state: world({ messages: { c2: [theirs("m1", written)] } }) });
		await openTalk(page, "Visita al cantiere");
		expect(
			await page.$eval('[data-message="m1"] pre', (pre) => {
				getSelection()?.selectAllChildren(pre);
				return getSelection()?.toString();
			}),
		).toBe(written);
		await page.done();
	}, 30_000);

	test("a long block of code is still code", async () => {
		const code = `\`\`\`py\n${"a_b = c * d  # [x]\n".repeat(3000)}\`\`\``;
		const page = await open({ state: world({ messages: { c2: [theirs("m1", code)] } }) });
		await openTalk(page, "Visita al cantiere");
		await page.waitForSelector('[data-message="m1"] pre');
		await page.done();
	}, 30_000);
});

describe("older messages being built", () => {
	const state = (count: number) => ({ conversations: [talk("c3", "Lunga")], messages: { c3: long(count) } });
	/** Gives the page one piece of idle time, if it asked for it. */
	const idle = () => {
		const queue = (window as unknown as { idle: (((deadline: unknown) => void) | undefined)[] }).idle;
		const work = queue.findLast(Boolean);
		queue.length = 0;
		work?.({});
		return !!work;
	};

	test("do not send back to the end who has just scrolled up", async () => {
		const page = await open({ state: state(600), idle: true });
		await openTalk(page, "Lunga");
		await frames(page);
		// Scrolled and, before the browser has said so, more of the conversation is built.
		await page.$eval(scroller, (e) => {
			e.scrollTop -= 400;
		});
		await page.evaluate(idle);
		await frames(page, 6);
		expect(await distance(page)).toBeGreaterThan(300);
		await page.done();
	}, 30_000);

	test("are built in larger pieces the longer the conversation is", async () => {
		const page = await open({ state: state(3000), idle: true });
		await openTalk(page, "Lunga");
		const pieces = await page.evaluate(async () => {
			const queue = (window as unknown as { idle: (((deadline: unknown) => void) | undefined)[] }).idle;
			let pieces = 0;
			while (document.querySelectorAll("[data-message]").length < 3000) {
				const work = queue.findLast(Boolean);
				queue.length = 0;
				if (work) {
					pieces++;
					work({});
				}
				await new Promise((resolve) => setTimeout(resolve));
			}
			return pieces;
		});
		// A hundred and twenty groups: one at a time would be as many pieces.
		expect(pieces).toBeLessThan(70);
		await page.done();
	}, 120_000);
});

// ---- How it scrolls on a slow phone. `VERA_MEASURE=1` measures the built app and prints the numbers.

type Measured = { frames: number; median: number; p95: number; worst: number; late: number; longestTask: number };

/** Every picture and every task from now until it is called. */
const watchFrames = async (page: Page) => {
	await page.evaluate(() => {
		const times: number[] = [];
		const tasks: number[] = [];
		const observer = new PerformanceObserver((list) => {
			for (const entry of list.getEntries()) tasks.push(entry.duration);
		});
		observer.observe({ type: "longtask" });
		let running = true;
		const frame = (now: number) => {
			times.push(now);
			if (running) requestAnimationFrame(frame);
		};
		requestAnimationFrame(frame);
		(window as unknown as { stop(): Measured }).stop = () => {
			running = false;
			for (const entry of observer.takeRecords()) tasks.push(entry.duration);
			observer.disconnect();
			const gaps = times.slice(1).map((time, i) => time - (times[i] as number));
			gaps.sort((a, b) => a - b);
			const at = (share: number) => Math.round(gaps[Math.floor((gaps.length - 1) * share)] ?? 0);
			return {
				frames: gaps.length,
				median: at(0.5),
				p95: at(0.95),
				worst: at(1),
				late: gaps.filter((gap) => gap > 25).length,
				longestTask: Math.round(Math.max(0, ...tasks)),
			};
		};
	});
	return () => page.evaluate(() => (window as unknown as { stop(): Measured }).stop());
};

const say = (what: string, numbers: Measured) => process.stdout.write(`${what} ${JSON.stringify(numbers)}\n`);

test.runIf(process.env.VERA_MEASURE)(
	"measures ten thousand events on a slowed processor",
	async () => {
		for (const slowed of [4, 6]) {
			const messages = [...long(5999), theirs("w", "Ci sono.", "writing")];
			const page = await open(
				{ state: { conversations: [talk("c3", "Lunga")], messages: { c3: messages } } },
				{ width: 390, height: 844 },
			);
			const session = await page.createCDPSession();
			await session.send("Emulation.setCPUThrottlingRate", { rate: slowed });
			const opening = await watchFrames(page);
			const began = Date.now();
			await openTalk(page, "Lunga");
			await page.waitForSelector('[data-message="w"]');
			const shown = Date.now() - began;
			await page.waitForFunction(() => document.querySelectorAll("[data-message]").length === 6000, {
				timeout: 120_000,
			});
			const whole = Date.now() - began;
			say(`x${slowed} shown in ${shown} ms, all 6000 messages in ${whole} ms`, await opening());

			const streaming = await watchFrames(page);
			for (let i = 0; i < 60; i++) {
				await page.evaluate(() => window.core.grow("c3", "w", " ancora qualche parola sul catalogo."));
				await sleep(30);
			}
			say(`x${slowed} an answer growing at the end`, await streaming());

			const scrolling = await watchFrames(page);
			for (const yDistance of [6000, 6000, 6000, -9000, 6000])
				await session.send("Input.synthesizeScrollGesture", {
					x: 195,
					y: 400,
					yDistance,
					speed: 4000,
					gestureSourceType: "touch",
				});
			const scrolled = await scrolling();
			const moved = await distance(page);
			say(`x${slowed} scrolling ${moved} px up`, scrolled);
			expect(moved).toBeGreaterThan(5000);
			await page.done();
		}
	},
	600_000,
);
