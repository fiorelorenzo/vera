// @vitest-environment node
// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* What is still missing before a first answer: this computer, a model account and a first agent. */
import axe from "axe-core";
import { describe, expect, test } from "vitest";
import { ADA, calls, ELIA, has, open, PORTATILE, press, serveApp, text, violations, world } from "../test/harness";

serveApp();

const asking = {
	request: "r1",
	name: "Portatile",
	system: "macOS 15.2 (arm64)",
	missing: null,
	address: "127.0.0.1",
	asked_at: Date.UTC(2027, 0, 2, 9, 30),
};
const bare = { team: { agents: [], computers: [] }, accounts: [] };

describe("before a first answer", () => {
	test("this computer is let in only by the yes on its card", async () => {
		const page = await open({ state: world({ ...bare, here: "not_connected" }) });
		await has(page, "Questo computer");
		await press(page, "Collega");
		await has(page, "Preparo il computer");
		expect(await calls(page, "connect_computer")).toMatchObject([{ language: "it" }]);
		await page.evaluate(() => window.core.connecting({ is: "downloading", done: 5, whole: 10 }));
		await page.waitForSelector("progress[value='5']");
		await page.evaluate((asking) => window.core.connecting({ is: "asking", asking }), asking);
		await has(page, "chiede di collegarsi");
		expect(await calls(page, "approve_computer")).toEqual([]);
		await page.evaluate(axe.source);
		expect(await violations(page)).toEqual([]);
		await press(page, "Collega");
		expect(await calls(page, "approve_computer")).toEqual([{ request: "r1" }]);
		await page.evaluate(() => window.core.connecting({ is: "installing", name: "Portatile" }));
		await has(page, "Avvio…");
		await page.evaluate((computer) => {
			window.core.team({ agents: [], computers: [computer] });
			window.core.connecting({ is: "done", name: "Portatile" });
		}, PORTATILE);
		// With the computer there, its card is gone.
		await page.waitForFunction(() => !document.body.innerText.includes("Questo computer"));
	}, 30_000);

	test("a no lets nothing in and gives up", async () => {
		const page = await open({ state: world({ ...bare, here: "not_connected" }) });
		await has(page, "Questo computer");
		await press(page, "Collega");
		await has(page, "Preparo il computer");
		await page.evaluate((asking) => window.core.connecting({ is: "asking", asking }), asking);
		await has(page, "chiede di collegarsi");
		const stopped = (await calls(page, "unwatch")).length;
		await press(page, "No");
		await page.waitForFunction(() => !document.body.innerText.includes("chiede di collegarsi"));
		expect(await calls(page, "refuse_computer")).toEqual([{ request: "r1" }]);
		expect(await calls(page, "approve_computer")).toEqual([]);
		expect(await calls(page, "unwatch")).toHaveLength(stopped + 1);
	}, 30_000);

	test("why it did not finish is said, with a way to try again", async () => {
		const page = await open({ state: world({ ...bare, here: "not_connected" }) });
		await has(page, "Questo computer");
		await press(page, "Collega");
		await has(page, "Preparo il computer");
		await page.evaluate(() => window.core.connecting({ is: "failed", why: "Il disco è pieno." }));
		await has(page, "Il disco è pieno.");
		await press(page, "Riprova");
		expect(await calls(page, "connect_computer")).toHaveLength(2);
	}, 30_000);

	test("a first agent is made with its name and look, and chosen for the next words", async () => {
		const page = await open({ state: world(bare) });
		await has(page, "Il tuo primo agente");
		await press(page, "Crea");
		await page.waitForSelector("input[maxlength='12']");
		await page.evaluate(axe.source);
		expect(await violations(page)).toEqual([]);
		await press(page, "Crea");
		// Without a name there is nobody to make.
		expect(await calls(page, "create_agent")).toEqual([]);
		await page.type("input[maxlength='12']", "Nina");
		await page.click("input[aria-label='Gufetto']");
		await page.click("input[aria-label='Verde']");
		await press(page, "Crea Nina");
		await page.waitForFunction(() => !document.body.innerText.includes("Il tuo primo agente"));
		expect(await calls(page, "create_agent")).toEqual([{ name: "Nina", look: { colour: "green", character: "owl" } }]);
	}, 30_000);

	test("with a computer, agents and an account there is nothing to do first", async () => {
		const page = await open({
			state: world({
				team: { agents: [ELIA, ADA], computers: [PORTATILE] },
				accounts: [{ id: "m1", provider: "anthropic" }],
				here: "connected",
			}),
		});
		await has(page, "Elia");
		const shown = await text(page);
		for (const step of ["Questo computer", "Modelli e account", "Il tuo primo agente"])
			expect(shown).not.toContain(step);
	}, 30_000);
});
