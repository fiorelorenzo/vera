// @vitest-environment node
import axe from "axe-core";
import { expect, test } from "vitest";
import { has, open, press, serveApp, violations } from "../test/harness";
import { models } from "../test/models";
import { notices } from "../vite.config";

// Ahead of the one of the config, which has no notices to give in a build that is not shipped.
serveApp([], [{ ...notices("left-pad 1.0.0 (MIT)\n\nCopyright (c) Nobody"), enforce: "pre" }]);

test("the notices of what the app carries are one line away in the settings", async () => {
	const page = await open({ state: models() });
	await press(page, "Il tuo menu");
	await page.click("[role=menu] button:last-child");
	await page.waitForSelector("[data-settings-pages]");
	await page.waitForFunction(() => document.body.innerText.includes("Licenze di terze parti"));
	await press(page, "Licenze di terze parti");
	await has(page, "left-pad 1.0.0 (MIT)");
	await page.evaluate(axe.source);
	expect(await violations(page)).toEqual([]);
	await page.done();
}, 60_000);
