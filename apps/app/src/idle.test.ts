// @vitest-environment node
/// <reference types="node" />
/* What wakes the main thread while nothing happens. A screen left open with a job at work is the app's longest state:
   what moves on it is moved by the compositor, and the page wakes only for what a face does now and then. */
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { atWork, open, openTalk, type Seeded, serveApp, step, working } from "../test/harness";

serveApp();

/** A job at work, with a step of it running and another agent's request waiting. */
const busy = (): Seeded => atWork([step("m2", "s1", "Controllo le prove", null)], working());

test("with a job at work the page is woken for the faces alone", async () => {
	const page = await open({ state: busy() });
	await openTalk(page, "Catalogo di primavera");
	await page.waitForSelector("[data-wait]", { visible: true });
	// Past what arrives with a screen.
	await sleep(1500);
	const cdp = await page.createCDPSession();
	// Whoever listens for a turn of an animation, wherever it does, has WebKit wake the page at each turn of each.
	for (const expression of ["window", "document", 'document.getElementById("root")']) {
		const { result } = await cdp.send("Runtime.evaluate", { expression });
		const { listeners } = await cdp.send("DOMDebugger.getEventListeners", { objectId: result.objectId as string });
		expect(
			listeners.map((l) => l.type).filter((type) => /animation(start|iteration|end)/i.test(type)),
			expression,
		).toEqual([]);
	}
	await cdp.send("Performance.enable");
	const styles = async () =>
		(await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "RecalcStyleCount")?.value ?? 0;
	const asked = await page.evaluateHandle(() => {
		const ask = window.requestAnimationFrame.bind(window);
		const count = { frames: 0 };
		window.requestAnimationFrame = (draw) => {
			count.frames++;
			return ask(draw);
		};
		return count;
	});
	const before = await styles();
	const seconds = 6;
	await sleep(seconds * 1000);
	expect(((await styles()) - before) / seconds, "styles worked out, each second").toBeLessThan(12);
	expect(
		(await asked.evaluate((count) => count.frames)) / seconds,
		"frames asked by scripts, each second",
	).toBeLessThan(6);
	// What never ends is an element of the page moved or faded, which needs no painting and no script.
	const painted = await page.evaluate(() =>
		document
			.getAnimations()
			.filter((a) => a.effect?.getTiming().iterations === Number.POSITIVE_INFINITY)
			.flatMap((a) => {
				const effect = a.effect as KeyframeEffect;
				const other = effect
					.getKeyframes()
					.flatMap((frame) => Object.keys(frame))
					.filter(
						(key) =>
							![
								"offset",
								"computedOffset",
								"easing",
								"composite",
								"opacity",
								"transform",
								"translate",
								"rotate",
								"scale",
							].includes(key),
					);
				return effect.target instanceof HTMLElement && !other.length ? [] : [`${effect.target?.nodeName} ${other}`];
			}),
	);
	expect(painted).toEqual([]);
}, 30_000);

test("an empty field lets go of the caret when nobody is there, and has it back with the first key", async () => {
	// Half a minute is a second here.
	const page = await open(
		{ state: busy() },
		{
			before: async (page) => {
				await page.evaluateOnNewDocument(`{
					const later = window.setTimeout.bind(window);
					window.setTimeout = (act, ms, ...rest) => later(act, ms > 25_000 ? 800 : ms, ...rest);
				}`);
			},
		},
	);
	await openTalk(page, "Catalogo di primavera");
	await page.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA");
	await page.waitForFunction(() => document.activeElement === document.body);
	// The first key has the caret back and is written, not lost.
	await page.keyboard.type("va");
	expect(await page.evaluate(() => (document.activeElement as HTMLTextAreaElement).value)).toBe("va");
	// With something written the field keeps it.
	await sleep(1500);
	expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("TEXTAREA");
}, 30_000);
