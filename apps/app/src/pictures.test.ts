// @vitest-environment node
/// <reference types="node" />
/* The pictures of the README: the built app with invented data, in both themes. They are taken again with
   `VERA_README_PICTURES="$PWD/docs/images" pnpm vitest run apps/app/src/pictures.test.ts` when a screen changes. */
import { join } from "node:path";
import type { Page } from "puppeteer-core";
import { test } from "vitest";
import {
	ADA,
	beside,
	did,
	ELIA,
	frames,
	mine,
	NOW,
	open,
	openTalk,
	PORTATILE,
	permission,
	type Seeded,
	serveApp,
	settle,
	step,
	talk,
	theirs,
	working,
} from "../test/harness";

serveApp();

const LAPTOP = { ...PORTATILE, name: "Laptop" };
const HOUR = 3_600_000;

const job = (id: string, title: string, agent: string, stands: string, at: number) => ({
	...talk(id, title, at),
	agent,
	stands,
});

const PUBLISH = permission("m2", "r1", {
	input: '{"command":"pnpm publish --filter catalogue"}',
	why: { by: "leaves", kind: "publication" },
});

const QUESTION = did("m2", {
	did: "request",
	request: "r2",
	ask: {
		kind: "question",
		questions: [
			{
				id: "q1",
				text: "When do we publish the catalogue?",
				header: null,
				options: [
					{ label: "2 March", description: "A Monday, and Sara Riva expects it" },
					{ label: "19 March", description: "After the two photos have arrived" },
				],
				multi: false,
				recommended: 0,
			},
		],
	},
	closed: null,
});

const team = { agents: [ELIA, ADA], computers: [LAPTOP] };
/* A connected plan, so that no card asks for one. */
const accounts = [{ id: "m1", provider: "anthropic" }];
const onLaptop = { computer: LAPTOP, without: null, working: false, doing: null, helpers: [] };
const conversations = (first: string) => [
	job("c1", "Spring catalogue", ELIA.id, first, NOW),
	job("c2", "Quote for Studio Nord", ADA.id, "done", NOW - HOUR),
	job("c3", "Photos of the site visit", ELIA.id, "done", NOW - 2 * HOUR),
	job("c4", "Print shop order", ADA.id, "failed", NOW - 3 * HOUR),
];

const asked = {
	c1: [mine("m1", "Publish the spring catalogue for Sara Riva"), theirs("m2", "The pages are ready.")],
};

const SCREENS: Record<string, { seed: Seeded; go?(page: Page): Promise<void> }> = {
	today: {
		seed: {
			state: {
				team,
				accounts,
				conversations: conversations("asks"),
				messages: asked,
				work: { c1: [QUESTION] },
				standing: { c1: beside({ now: onLaptop }) },
			},
		},
	},
	job: {
		seed: {
			state: {
				team,
				accounts,
				conversations: conversations("working"),
				messages: {
					c1: [
						mine("m1", "Prepare the spring catalogue for Sara Riva"),
						theirs(
							"m2",
							"I read last year's pages and the new price list. Here is where it stands:\n\n1. **12 pages** laid out with the new prices\n2. Two photos of the showroom are still missing\n3. The proof is ready for Paolo Greco to read\n\nI am checking the links before I publish.",
						),
					],
				},
				work: {
					c1: [
						step("m1", "read", "Reads last year's catalogue", true),
						step("m1", "prices", "Takes the new prices", true),
						step("m2", "check", "Checks the pages", true),
						PUBLISH,
					],
				},
				standing: { c1: working({ now: { ...onLaptop, working: true } }) },
			},
		},
		go: (page) => openTalk(page, "Spring catalogue"),
	},
};

test.runIf(process.env.VERA_README_PICTURES)(
	"takes the pictures of the README",
	async () => {
		for (const [name, screen] of Object.entries(SCREENS))
			for (const theme of ["light", "dark"] as const) {
				const page = await open(screen.seed, { lang: "en", theme, width: 1200, height: 750 });
				await page.setViewport({ width: 1200, height: 750, deviceScaleFactor: 1.5 });
				await screen.go?.(page);
				await frames(page);
				await settle(page);
				await page.screenshot({
					path: join(process.env.VERA_README_PICTURES as string, `${name}-${theme}.png`) as `${string}.png`,
				});
				await page.done();
			}
	},
	120_000,
);
