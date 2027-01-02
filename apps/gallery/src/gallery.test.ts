// @vitest-environment node
/// <reference types="node" />
/* The gallery in a real browser, the installed Chrome: what only a browser can tell, like contrast, sizes, keys and
   what moves. */
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import axe from "axe-core";
import puppeteer, { type Browser, type ElementHandle, type Page, type SerializedAXNode } from "puppeteer-core";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { HOLD_MS } from "../../../packages/ui/src/Button";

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
				if (e.scrollWidth > e.clientWidth + 1 && !e.matches(".unseen")) found.push(`cut: ${name(e)}`);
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

test("a face at rest blinks now and then, and not for who asked for less motion", async () => {
	/* A blink is the shut eyes shown for a moment: an animation of their layer, and nothing of the drawing. */
	const blinked = (page: Page) =>
		page.waitForFunction(
			() =>
				document
					.getAnimations()
					.some((a) => a.effect instanceof KeyframeEffect && a.effect.target?.hasAttribute("data-lids")),
			{ polling: 40, timeout: 8000 },
		);
	const page = await open("en", "light");
	await page.$eval("[data-character]", (e) => e.scrollIntoView());
	await page.bringToFront();
	await blinked(page);
	await page.close();
	const still = await open("en", "light", 1280, "reduce");
	await still.$eval("[data-character]", (e) => e.scrollIntoView());
	await still.bringToFront();
	await expect(blinked(still)).rejects.toThrow();
	await still.close();
}, 40_000);

test("nothing moves without end, except a wait, what waits for the person, and a face that breathes", async () => {
	const endless = (page: Page) =>
		page.evaluate(() =>
			document
				.getAnimations()
				.filter((a) => a.effect?.getTiming().iterations === Infinity)
				.map((a) => {
					const target = a.effect instanceof KeyframeEffect ? a.effect.target : null;
					if (target?.closest("[data-wait]")) return "wait";
					/* A face in front of the person, or one asleep, breathes. */
					if (target?.matches("[data-lively], [data-state=asleep]")) return "breathing";
					if (target?.closest("[data-state=waiting]")) return "waiting";
					return target?.closest("[aria-busy=true]") ? "writing" : `other: ${target?.outerHTML.slice(0, 80)}`;
				}),
		);
	const page = await open("en", "light");
	// Messages off the screen are not laid out, and nothing of them moves.
	await page.$eval('[role="listitem"][aria-busy="true"]', (e) => e.scrollIntoView());
	await page.waitForFunction(() => document.getAnimations().length > 1);
	expect(new Set(await endless(page))).toEqual(new Set(["wait", "waiting", "breathing"]));
	await page.close();
	const still = await open("en", "light", 1280, "reduce");
	await (await named(still, "button", "Next state")).click();
	// With less motion only a wait still changes, and only how strong it is drawn.
	const moving = await still.evaluate(() =>
		document.getAnimations().flatMap((a) => {
			const effect = a.effect as KeyframeEffect;
			const changes = effect.getKeyframes().flatMap((frame) => Object.keys(frame));
			const other = changes.filter(
				(key) => !["offset", "computedOffset", "easing", "composite", "opacity"].includes(key),
			);
			return effect.target?.closest("[data-wait]") && !other.length ? [] : [effect.target?.outerHTML.slice(0, 80)];
		}),
	);
	expect(moving).toEqual([]);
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
			// In the dialog, or nowhere while the focus goes round: never on the page behind it.
			expect(
				await page.evaluate(
					() => document.activeElement === document.body || !!document.activeElement?.closest("dialog"),
				),
			).toBe(true);
		}
		// On a button that is only a drawing, its name shows, and the first Escape takes only that away.
		const close = await named(page, "dialog[open] button", "Close");
		await page.evaluate(() => (document.activeElement as HTMLElement).blur());
		await close.focus();
		await page.waitForSelector("[popover]");
		await page.keyboard.press("Escape");
		await page.waitForFunction(() => !document.querySelector("[popover]"));
		expect(await page.$("dialog[open]")).not.toBeNull();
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
		const held = () =>
			page.evaluate(() =>
				[...document.querySelectorAll("section")]
					.map((section) => section.textContent ?? "")
					.find((text) => text.startsWith("HeldButton")),
			);
		await (await named(page, "button", "Hold to pay")).focus();
		await page.keyboard.press("Space");
		// The browser's own clock runs the press, so only time that has really passed shows that nothing is coming.
		await sleep(HOLD_MS + 250);
		expect(await held()).not.toContain("paid");
		await page.keyboard.down("Space");
		await page.waitForFunction(() =>
			[...document.querySelectorAll("section")].some(
				(s) => s.textContent?.startsWith("HeldButton") && s.textContent.includes("paid"),
			),
		);
		await page.keyboard.up("Space");
		await sleep(HOLD_MS + 250);
		expect(await held()).toContain("€84.20 paid");
		await page.close();
	}, 30_000);
});

/** The share of a held button that its fill covers, from what is painted. */
const filled = (page: Page) =>
	page.evaluate(async () => {
		const button = document.querySelector("main button[data-held]") as HTMLElement;
		button.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
		for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
		const share = new DOMMatrix(getComputedStyle(button, "::before").transform).a;
		button.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true }));
		return share;
	});

test("with less motion the held button still fills step by step, and never looks done before it is", async () => {
	const page = await open("en", "light", 1280, "reduce");
	expect(await filled(page)).toBeLessThan(0.5);
	await (await named(page, "button", "Hold to pay")).focus();
	await page.keyboard.down("Space");
	// Halfway through it shows part of the fill.
	await page.waitForFunction(() => {
		const share = new DOMMatrix(
			getComputedStyle(document.querySelector("main button[data-held]") as Element, "::before").transform,
		).a;
		return share > 0 && share < 1;
	});
	await page.keyboard.up("Space");
	await page.close();
}, 30_000);

test("a scroll that starts on the payment button scrolls, and pays nothing", async () => {
	const page = await open("en", "light");
	await page.setViewport({ width: 390, height: 700, hasTouch: true, isMobile: true });
	await page.waitForSelector("main button[data-held]");
	const button = await named(page, "button", "Hold to pay");
	await button.evaluate((e) => e.scrollIntoView({ block: "center" }));
	const box = await button.boundingBox();
	if (!box) throw new Error("the button is not shown");
	const [x, y] = [box.x + box.width / 2, box.y + box.height - 4];
	await page.touchscreen.touchStart(x, y);
	// Still inside the button: what takes the finger is the scrolling of the page.
	for (let moved = 8; moved <= 40; moved += 8) await page.touchscreen.touchMove(x, y - moved);
	await sleep(HOLD_MS + 250);
	await page.touchscreen.touchEnd();
	expect(await page.evaluate(() => document.body.textContent?.split("€84.20 paid").length)).toBe(2);
	await page.close();
}, 30_000);

/** Every part of an element is on the screen. */
const onScreen = (page: Page, selector: string) =>
	page.$eval(selector, (e) => {
		const box = e.getBoundingClientRect();
		return box.top >= 0 && box.left >= 0 && box.bottom <= innerHeight && box.right <= innerWidth;
	});

test("a long menu stays on a phone, scrolls, and reaches its last item with the keys", async () => {
	const page = await open("en", "light");
	await page.setViewport({ width: 390, height: 640 });
	const trigger = await named(page, "button", "Where it works");
	for (const block of ["start", "center", "end"] as const) {
		await trigger.evaluate((e, block) => e.scrollIntoView({ block }), block);
		await trigger.focus();
		await page.keyboard.press("Enter");
		await page.waitForSelector('[role="menu"]');
		await settle(page);
		expect(await onScreen(page, '[role="menu"]'), block).toBe(true);
		await page.keyboard.press("End");
		expect(await focused(page)).toContain("Computer 20");
		expect(await onScreen(page, '[role="menu"] button:last-child'), block).toBe(true);
		await page.keyboard.press("Escape");
	}
	await page.close();
}, 30_000);

test("in a row that gives no width, a panel and a conversation keep one", async () => {
	const page = await open("en", "light");
	const widths = await page.$$eval("[data-shrunk] > *", (parts) => parts.map((e) => e.getBoundingClientRect().width));
	expect(widths.length).toBe(2);
	for (const width of widths) expect(width).toBeGreaterThan(200);
	await page.close();
}, 30_000);

test("with the colours of the system, what is on and what is written in still show", async () => {
	const page = await open("en", "light");
	const session = await page.createCDPSession();
	await session.send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
	await page.focus("main input[type=text]");
	await settle(page);
	const seen = await page.evaluate(() => {
		const canvas = getComputedStyle(document.body).backgroundColor;
		const [on, off] = ["Initiative", "Memory"].map((name) =>
			[...document.querySelectorAll("label")]
				.find((l) => l.textContent?.startsWith(name))
				?.querySelector("input[role=switch]"),
		) as Element[];
		const style = (e: Element, part?: string) => getComputedStyle(e, part);
		const chosen = document.querySelector("fieldset input:checked + span") as Element;
		const field = (document.activeElement as Element).parentElement as Element;
		return {
			knob: style(off as Element, "::after").backgroundColor !== canvas,
			onAndOff: style(on as Element).backgroundColor !== style(off as Element).backgroundColor,
			chosen: style(chosen).outlineStyle !== "none",
			field: style(field).outlineStyle !== "none",
		};
	});
	expect(seen).toEqual({ knob: true, onAndOff: true, chosen: true, field: true });
	await page.close();
}, 30_000);

test.each([
	["it", 390],
	["en", 390],
	["it", 1280],
] as const)(
	"with text at 150%, in %s at %i px, everything fits and nothing is cut",
	async (lang, width) => {
		const page = await open(lang, "light", width);
		await page.addStyleTag({ content: ":root { font-size: 150%; }" });
		await settle(page);
		const wrong = () =>
			page.evaluate(() => {
				const found: string[] = [];
				if (document.documentElement.scrollWidth > innerWidth) {
					const wide = [...document.querySelectorAll("main *")].filter(
						(e) => e.getBoundingClientRect().right > innerWidth + 1,
					);
					found.push(`sideways: ${wide.slice(0, 5).map((e) => `${e.tagName} ${e.textContent?.slice(0, 20)}`)}`);
				}
				const all = "button, label, h2, h3, p, figcaption, [role=tab], [role=menu], dialog[open]";
				for (const e of document.querySelectorAll<HTMLElement>(all)) {
					const name = `${e.tagName} ${e.textContent?.slice(0, 40)}`;
					if (e.scrollWidth > e.clientWidth + 1 && !e.matches(".unseen")) found.push(`cut: ${name}`);
					if (e.matches("[role=menu], dialog")) {
						const box = e.getBoundingClientRect();
						if (box.left < 0 || box.right > innerWidth) found.push(`off the screen: ${name}`);
					}
				}
				return found;
			});
		expect(await wrong()).toEqual([]);
		await (await named(page, "button", lang === "it" ? "Dove lavora" : "Where it works")).click();
		await page.waitForSelector('[role="menu"]');
		await settle(page);
		expect(await wrong()).toEqual([]);
		await page.keyboard.press("Escape");
		await (await named(page, "button", lang === "it" ? "Apri la finestra" : "Open the dialog")).click();
		await page.waitForSelector("dialog[open]");
		await settle(page);
		expect(await wrong()).toEqual([]);
		await page.close();
	},
	30_000,
);

test("on a phone a held button is as wide as its panel, with the way out under it", async () => {
	const page = await open("en", "light", 390);
	const [button, foot] = await page.$eval("main footer [data-held]", (e) => [
		e.getBoundingClientRect().width,
		(e.parentElement as HTMLElement).getBoundingClientRect().width,
	]);
	expect(button).toBeGreaterThan((foot as number) * 0.85);
	await page.close();
}, 30_000);

test("with large text what a panel says beside its title goes under it, not one word per line", async () => {
	const page = await open("it", "light", 390);
	await page.addStyleTag({ content: ":root { font-size: 150%; }" });
	await settle(page);
	const lines = await page.$$eval("main section header span", (all) =>
		all
			.filter((e) => e.textContent)
			.map((e) => Math.round(e.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(e).lineHeight))),
	);
	expect(Math.max(...lines)).toBeLessThanOrEqual(2);
	await page.close();
}, 30_000);

test("a menu opened from a row lies over the rows below, and takes their clicks", async () => {
	const page = await open("en", "light");
	const trigger = await named(page, "button", "Actions on the booking");
	await trigger.evaluate((e) => e.scrollIntoView({ block: "center" }));
	await trigger.click();
	await page.waitForSelector('[role="menu"]');
	await settle(page);
	const covered = await page.$$eval('[role="menu"] button', (items) =>
		items
			// Every part of an item has to be its own, also where a button of a row below lies under it.
			.filter((item) => {
				const box = item.getBoundingClientRect();
				for (let x = box.left + 4; x < box.right; x += 12)
					if (!item.contains(document.elementFromPoint(x, box.y + box.height / 2))) return true;
				return false;
			})
			.map((item) => item.textContent),
	);
	expect(covered).toEqual([]);
	await page.close();
}, 30_000);

/** The names of everything a screen reader can reach. */
async function heard(page: Page) {
	const names: string[] = [];
	const walk = (node: SerializedAXNode) => {
		names.push(node.name ?? "");
		for (const child of node.children ?? []) walk(child);
	};
	const tree = await page.accessibility.snapshot({ interestingOnly: false });
	if (tree) walk(tree);
	return names;
}

test("what is announced while a dialog is open can be heard, and after it closes too", async () => {
	const page = await open("en", "light");
	const announced = async (text: string) => {
		await page.waitForFunction(
			(text) => [...document.querySelectorAll('[role="status"]')].some((region) => region.textContent === text),
			{},
			text,
		);
		expect(await heard(page)).toContain(text);
	};
	await (await named(page, "button", "Open the dialog")).click();
	await page.waitForSelector("dialog[open]");
	await (await named(page, "button", "Save")).click();
	await announced("The change was not saved");
	await page.keyboard.press("Escape");
	await page.waitForFunction(() => !document.querySelector("dialog[open]"));
	await (await named(page, "button", "Announce")).click();
	await announced("The change was not saved");
	// Said by the button that also closes the dialog, it is not left inside it.
	await (await named(page, "button", "Open the dialog")).click();
	await page.waitForSelector("dialog[open]");
	await (await named(page, "button", "Delete the conversation")).click();
	await announced("The conversation is deleted");
	await page.close();
}, 30_000);

test("with the colours of the system, the focus is seen on what is already chosen", async () => {
	const page = await open("en", "light");
	const session = await page.createCDPSession();
	await session.send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
	// A key first, so that the focus given next is a keyboard's.
	await page.keyboard.press("Tab");
	const look = (selector: string, focus: boolean) =>
		page.$eval(
			selector,
			(control, focus) => {
				if (focus) (control as HTMLElement).focus();
				else (document.activeElement as HTMLElement).blur();
				const painted = control.matches("input") ? (control.nextElementSibling as Element) : control;
				const { outlineStyle, outlineOffset, outlineColor } = getComputedStyle(painted);
				return { outlineStyle, outside: Number.parseFloat(outlineOffset) > 0, outlineColor };
			},
			focus,
		);
	for (const chosen of [
		"fieldset input:checked",
		"fieldset > div input:checked",
		'[role="tab"][aria-selected="true"]',
	]) {
		const [still, focused] = [await look(chosen, false), await look(chosen, true)];
		expect(focused, chosen).toMatchObject({ outlineStyle: "solid", outside: true });
		expect(still.outside, chosen).toBe(false);
	}
	await page.close();
}, 30_000);

test("a menu lined up with the right of its button stays on a phone when that is at the left", async () => {
	const page = await open("en", "light", 390);
	const trigger = await named(page, "button", "More actions");
	await trigger.evaluate((e) => e.scrollIntoView({ block: "center" }));
	await trigger.click();
	await page.waitForSelector('[role="menu"]');
	await settle(page);
	expect(await onScreen(page, '[role="menu"]')).toBe(true);
	await page.close();
}, 30_000);

test("what a screen says about a held button is added to how to use it", async () => {
	const page = await open("en", "light");
	const tree = await page.accessibility.snapshot({ interestingOnly: false });
	const described: string[] = [];
	const walk = (node: SerializedAXNode) => {
		if (node.role === "button" && node.name === "Hold to pay") described.push(node.description ?? "");
		for (const child of node.children ?? []) walk(child);
	};
	if (tree) walk(tree);
	expect(described).toContain("Hold to confirm Add a card first");
	await page.close();
}, 30_000);

test("a message that has not left yet says that it is waiting", async () => {
	const page = await open("en", "light");
	expect(await page.$eval('[data-how="waiting"]', (row) => row.textContent)).toContain("Waiting");
	await page.close();
}, 30_000);

describe("the name of a button that is only a drawing", () => {
	/** The popover on show, and where it stands against the button it explains. */
	const shown = (page: Page) =>
		page.evaluate(() => {
			const tips = [...document.querySelectorAll<HTMLElement>("[popover]")];
			const button = document.activeElement?.getBoundingClientRect() as DOMRect;
			const bubble = tips[0]?.firstElementChild?.getBoundingClientRect();
			return {
				names: tips.map((t) => t.textContent),
				hidden: tips.map((t) => t.getAttribute("aria-hidden")),
				over: !!bubble && bubble.bottom > button.top && bubble.top < button.bottom,
				inside: !!bubble && bubble.left >= 0 && bubble.right <= document.documentElement.clientWidth,
			};
		});
	const first = "[data-tips] button";
	const tabbed = async (page: Page) => {
		await page.$eval(first, (e) => e.scrollIntoView({ block: "center" }));
		await page.focus(first);
		await page.keyboard.press("Tab");
		await page.keyboard.down("Shift");
		await page.keyboard.press("Tab");
		await page.keyboard.up("Shift");
	};

	test("shows at once with the keyboard, over nothing it explains, inside the window, until Escape", async () => {
		const page = await open("it", "light", 390);
		await tabbed(page);
		expect(await shown(page)).toEqual({ names: ["Allega"], hidden: ["true"], over: false, inside: true });
		await page.keyboard.press("Escape");
		expect((await shown(page)).names).toEqual([]);
		await page.close();
	}, 30_000);

	test("shows when the pointer rests, stays while the pointer goes onto it, and there is one at a time", async () => {
		const page = await open("it", "light");
		await tabbed(page);
		const second = (await page.$$(first))[1] as ElementHandle<Element>;
		await second.hover();
		await page.waitForFunction(() => document.querySelector("[popover]")?.textContent === "Chiudi");
		expect((await shown(page)).names).toEqual(["Chiudi"]);
		const bubble = await page.$("[popover] > span");
		await bubble?.hover();
		await sleep(100);
		expect((await shown(page)).names).toEqual(["Chiudi"]);
		await page.mouse.move(0, 0);
		await page.waitForFunction(() => !document.querySelector("[popover]"));
		await page.close();
	}, 30_000);

	test("shows on a long press, which then does not act", async () => {
		const page = await open("it", "light", 390);
		await page.setViewport({ width: 390, height: 900, hasTouch: true, isMobile: true });
		const menu = (await named(page, "button[aria-haspopup=menu]", "Altre azioni")) as ElementHandle<Element>;
		await menu.scrollIntoView();
		const box = (await menu.boundingBox()) as { x: number; y: number; width: number; height: number };
		const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
		await page.touchscreen.touchStart(x, y);
		await sleep(700);
		await page.touchscreen.touchEnd();
		await sleep(100);
		expect(await page.$eval("[popover]", (e) => e.textContent)).toBe("Altre azioni");
		expect(await menu.evaluate((e) => e.getAttribute("aria-expanded"))).toBe("false");
		// A tap after it acts.
		await page.touchscreen.tap(x, y);
		await page.waitForSelector("[role=menu]");
		await page.close();
	}, 30_000);
});
