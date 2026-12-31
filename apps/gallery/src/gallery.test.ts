// @vitest-environment node
/// <reference types="node" />
/* The gallery in a real browser, the installed Chrome: what only a browser can tell, like contrast, sizes, keys and
   what moves. */
import { fileURLToPath } from "node:url";
import axe from "axe-core";
import puppeteer, { type Browser, type ElementHandle, type Page } from "puppeteer-core";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

declare global {
	interface Window {
		axe: typeof axe;
		/** Set by a test, to see that the page was not loaded again. */
		kept?: boolean;
	}
}

let server: ViteDevServer;
let browser: Browser;
let address: string;

beforeAll(async () => {
	server = await createServer({
		root: fileURLToPath(new URL("..", import.meta.url)),
		logLevel: "error",
		server: { host: "127.0.0.1", port: 0, strictPort: false },
	});
	await server.listen();
	address = server.resolvedUrls?.local[0] as string;
	browser = await puppeteer.launch({ channel: "chrome", args: ["--no-sandbox"] });
}, 60_000);

afterAll(async () => {
	await browser?.close();
	await server?.close();
});

async function open(lang: "it" | "en", theme: "light" | "dark", width = 1280, motion = "no-preference") {
	const page = await browser.newPage();
	// A wait that will never end says which one it was, before the test as a whole gives up.
	page.setDefaultTimeout(10_000);
	await page.setViewport({ width, height: 900 });
	await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: motion }]);
	await page.goto(`${address}?lang=${lang}&theme=${theme}`, { waitUntil: "networkidle0" });
	await page.waitForSelector("main section");
	await page.evaluate(() => document.fonts.ready.then(() => {}));
	return page;
}

/** Waits for what was just opened to have arrived, so that nothing is judged half faded in. */
const settle = (page: Page) =>
	page.evaluate(async () => {
		const ending = document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity);
		await Promise.all(ending.map((a) => a.finished.catch(() => {})));
	});

async function violations(page: Page) {
	await settle(page);
	await page.evaluate(axe.source);
	return page.evaluate(async () => {
		const found = await window.axe.run(document);
		return found.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
	});
}

/** The first element of a kind whose name or text is this. */
async function named(page: Page, selector: string, name: string) {
	const found = await page.evaluateHandle(
		(selector, name) =>
			[...document.querySelectorAll<HTMLElement>(selector)].find(
				(e) => (e.getAttribute("aria-label") ?? e.textContent)?.trim() === name,
			),
		selector,
		name,
	);
	const element = found.asElement();
	if (!element) throw new Error(`no ${selector} named ${name}`);
	return element as ElementHandle<HTMLElement>;
}
const focused = (page: Page) =>
	page.evaluate(() => {
		const e = document.activeElement ?? document.body;
		return (e.getAttribute("aria-label") || e.closest("label")?.textContent || e.textContent || e.tagName).trim();
	});
const checked = (page: Page) =>
	page.evaluate(() => document.activeElement instanceof HTMLInputElement && document.activeElement.checked);

describe.each(["light", "dark"] as const)("in the %s theme", (theme) => {
	test.each([
		["it", 1280],
		["en", 1280],
		["it", 390],
		["en", 390],
	] as const)(
		"an automatic accessibility check finds nothing, in %s at %i px",
		async (lang, width) => {
			const page = await open(lang, theme, width);
			expect(await violations(page)).toEqual([]);
			// What is open only on request is checked open.
			await (await named(page, "button", lang === "it" ? "Veloce" : "Quick")).click();
			await page.waitForSelector('[role="menu"]');
			expect(await violations(page)).toEqual([]);
			await page.keyboard.press("Escape");
			await (await named(page, "button", lang === "it" ? "Apri la finestra" : "Open the dialog")).click();
			await page.waitForSelector("dialog[open]");
			expect(await violations(page)).toEqual([]);
			await page.close();
		},
		60_000,
	);
});

test.each(["it", "en"] as const)(
	"at phone width everything fits and can be hit with a finger, in %s",
	async (lang) => {
		const page = await open(lang, "light", 390);
		const wrong = await page.evaluate(() => {
			const name = (e: Element) => `${e.tagName} ${e.getAttribute("aria-label") ?? e.textContent?.slice(0, 40)}`;
			const found: string[] = [];
			if (document.documentElement.scrollWidth > innerWidth) found.push("the page scrolls sideways");
			for (const e of document.querySelectorAll<HTMLElement>("button, input, textarea, [role=tab]")) {
				// A radio and a checkbox are hit on their label.
				const hit = e.matches("input[type=radio], input[type=checkbox]") ? (e.closest("label") as Element) : e;
				const box = hit.getBoundingClientRect();
				if (box.width < 43.5 || box.height < 43.5) found.push(`small: ${name(e)} ${box.width}x${box.height}`);
			}
			for (const e of document.querySelectorAll<HTMLElement>("button, label, h2, h3, p, figcaption"))
				if (e.scrollWidth > e.clientWidth + 1 && e.clientWidth > 1) found.push(`cut: ${name(e)}`);
			return found;
		});
		expect(wrong).toEqual([]);
		await page.close();
	},
	30_000,
);

test("switching language changes every text at once, without loading again", async () => {
	const text = (page: Page) =>
		page.evaluate(() => {
			const main = document.querySelector("main") as HTMLElement;
			const names = [...main.querySelectorAll("[aria-label], [placeholder]")].map(
				(e) => `${e.getAttribute("aria-label")} ${e.getAttribute("placeholder")}`,
			);
			return [main.textContent, ...names].join("\n");
		});
	const page = await open("it", "light");
	const italian = await text(page);
	await page.evaluate(() => {
		window.kept = true;
	});
	await (await named(page, "label", "English")).click();
	const switched = await text(page);
	expect(await page.evaluate(() => window.kept)).toBe(true);
	expect(await page.evaluate(() => document.documentElement.lang)).toBe("en");
	const fresh = await open("en", "light");
	expect(switched).toBe(await text(fresh));
	expect(switched).not.toBe(italian);
	await page.close();
	await fresh.close();
}, 30_000);

test("nothing moves without end, except what waits for the person or is being written", async () => {
	const endless = (page: Page) =>
		page.evaluate(() =>
			document
				.getAnimations()
				.filter((a) => a.effect?.getTiming().iterations === Infinity)
				.map((a) => {
					const target = a.effect instanceof KeyframeEffect ? a.effect.target : null;
					if (target?.closest("[data-state=waiting]")) return "waiting";
					return target?.closest("[aria-busy=true]") ? "writing" : `other: ${target?.outerHTML.slice(0, 80)}`;
				}),
		);
	const page = await open("en", "light");
	expect(new Set(await endless(page))).toEqual(new Set(["waiting", "writing"]));
	await page.close();
	const still = await open("en", "light", 1280, "reduce");
	await (await named(still, "button", "Next state")).click();
	expect(await still.evaluate(() => document.getAnimations().length)).toBe(0);
	await still.close();
}, 30_000);

describe("with the keyboard alone", () => {
	test("arrows move inside a choice, and Tab leaves it", async () => {
		const page = await open("en", "light");
		await (await named(page, "main label", "Light")).click();
		await page.keyboard.press("ArrowRight");
		expect(await focused(page)).toBe("Dark");
		expect(await checked(page)).toBe(true);
		await page.keyboard.press("Tab");
		expect(await focused(page)).toContain("On 2 March");
		await page.keyboard.press("ArrowDown");
		expect(await focused(page)).toContain("On 19 March");
		await page.keyboard.press("Tab");
		expect(await focused(page)).toContain("Initiative");
		await page.keyboard.press("Space");
		expect(await checked(page)).toBe(false);
		await page.focus('input[type="range"]');
		await page.keyboard.press("ArrowRight");
		expect(await page.$eval('input[type="range"]', (e) => e.value)).toBe("50");
		await page.close();
	}, 30_000);

	test("tabs move with the arrows, Home and End", async () => {
		const page = await open("en", "light");
		await (await named(page, "[role=tab]", "Changes")).focus();
		for (const [key, at] of [
			["ArrowLeft", "Plan"],
			["ArrowRight", "Changes"],
			["End", "Plan"],
			["Home", "Changes"],
		] as const) {
			await page.keyboard.press(key);
			expect(await focused(page)).toBe(at);
		}
		await page.keyboard.press("Tab");
		expect(await page.evaluate(() => document.activeElement?.getAttribute("role"))).toBe("tabpanel");
		await page.close();
	}, 30_000);

	test("a menu opens on its button, moves with the arrows and gives the focus back", async () => {
		const page = await open("en", "light");
		const trigger = await named(page, "button", "Quick");
		await trigger.focus();
		await page.keyboard.press("Enter");
		await page.waitForSelector('[role="menu"]');
		expect(await focused(page)).toContain("Quick");
		await page.keyboard.press("ArrowDown");
		expect(await focused(page)).toContain("Best");
		await page.keyboard.press("ArrowDown");
		expect(await focused(page)).toContain("Quick");
		await page.keyboard.press("Escape");
		expect(await page.$('[role="menu"]')).toBeNull();
		expect(await trigger.evaluate((e) => e === document.activeElement)).toBe(true);
		await page.keyboard.press("Enter");
		await page.waitForSelector('[role="menu"]');
		await page.keyboard.press("Tab");
		expect(await page.$('[role="menu"]')).toBeNull();
		expect(await focused(page)).toBe("More actions");
		await page.close();
	}, 30_000);

	test("a menu closes when the person clicks elsewhere, and a choice made with a click is taken", async () => {
		const page = await open("en", "light");
		await (await named(page, "button", "Quick")).click();
		await (await named(page, '[role="menuitemradio"]', "BestThe highest quality")).click();
		expect(await page.$('[role="menu"]')).toBeNull();
		await (await named(page, "button", "Best")).click();
		await page.mouse.click(5, 450);
		expect(await page.$('[role="menu"]')).toBeNull();
		await page.close();
	}, 30_000);

	test("a dialog keeps the focus inside, closes with Escape and gives the focus back", async () => {
		const page = await open("en", "light");
		const trigger = await named(page, "button", "Open the dialog");
		await trigger.focus();
		await page.keyboard.press("Enter");
		await page.waitForSelector("dialog[open]");
		for (let i = 0; i < 5; i++) {
			await page.keyboard.press("Tab");
			expect(await page.evaluate(() => !document.activeElement?.closest("main section > div > button"))).toBe(true);
		}
		await page.keyboard.press("Escape");
		await page.waitForFunction(() => !document.querySelector("dialog[open]"));
		expect(await trigger.evaluate((e) => e === document.activeElement)).toBe(true);
		// It opens again, after having been closed by the browser and not by its button.
		await page.keyboard.press("Enter");
		await page.waitForSelector("dialog[open]");
		await settle(page);
		await page.mouse.click(5, 5);
		await page.waitForFunction(() => !document.querySelector("dialog[open]"));
		await page.close();
	}, 30_000);

	test("a payment needs Space held, and a tap of the key does nothing", async () => {
		const page = await open("en", "light");
		await (await named(page, "button", "Hold to pay")).focus();
		await page.keyboard.press("Space");
		await page.keyboard.down("Space");
		// The press ends by itself. Had the tap paid too, the amount would be twice this.
		const paid = await page.waitForFunction(() =>
			[...document.querySelectorAll("section")]
				.map((section) => section.textContent)
				.find((text) => text?.startsWith("HeldButton") && text.includes("paid")),
		);
		await page.keyboard.up("Space");
		expect(await paid.jsonValue()).toContain("€84.20 paid");
		await page.close();
	}, 30_000);
});
