// @vitest-environment node
// biome-ignore-all lint/performance/useDomNodeTextContent: what is on the screen is what is asked for
/// <reference types="node" />
/* What a job changed, in the built app: the list beside the conversation, a difference, comments on its lines, the
   checks, bringing it into the project; and a thousand files, a computer that is off, a phone. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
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
	PORTATILE,
	press,
	type Seeded,
	type Shown,
	serveApp,
	settle,
	step,
	theirs,
} from "../test/harness";

serveApp();

const PATH = "src/prenota/disponibilita.ts";
const line = (kind: "same" | "added" | "removed", text: string) => ({ kind, text, cut: false });
const DIFF = {
	hunks: [
		{
			old: 8,
			new: 8,
			lines: [
				line("same", "export async function prenota(giorno: string, ora: string) {"),
				line("removed", "  const inizio = new Date(`${giorno}T${ora}`)"),
				line("added", '  const inizio = inZona(giorno, ora, "Europe/Rome")'),
				line("same", "  return calendario.scrivi({ inizio })"),
				line("same", "}"),
			],
		},
	],
	folded: true,
	cut: false,
	unknown_before: false,
	size_before: 400,
	size: 420,
	before: null,
	after: null,
};
const file = (path: string, more: object = {}) => ({
	path,
	from: null,
	state: "changed",
	added: 1,
	removed: 1,
	content: "text",
	...more,
});
const REVIEW = {
	files: [
		file(PATH),
		file("src/pagine/contatti.tsx", { state: "added", added: 24, removed: 0 }),
		file("foto/studio.png", { content: "picture", added: null, removed: null }),
		file("dati/archivio.bin", { content: "binary", state: "removed", added: null, removed: null }),
	],
	more: 0,
	described: {
		summary: "Le visite ora si salvano con l'ora di Roma, e la pagina contatti ha l'indirizzo di Studio Nord.",
		parts: [
			{ title: "Orari delle visite", why: "Le 15 venivano salvate come 14.", files: [PATH] },
			{ title: "Pagina contatti", why: "Mancava l'indirizzo dello studio.", files: ["src/pagine/contatti.tsx"] },
		],
	},
	branch: { name: "vera/orari-visite", into: "main", ahead: 1, commits: 1, uncommitted: false, published: null },
	in_place: false,
};
const DIFFS = {
	[PATH]: DIFF,
	"dati/archivio.bin": { ...DIFF, hunks: [], folded: false, size_before: 2_400_000, size: null },
};

const world = (more: object = {}, review: object = REVIEW, standing: object = beside()): Seeded => ({
	state: atWork(
		[step("m2", "test", "Provo il modulo", true), did("m2", { did: "changed", files: 4, added: 25, removed: 1 })],
		standing,
		{
			messages: {
				c1: [
					mine("m1", "Sistema l'ora delle visite"),
					theirs("m2", "Fatto: le visite ora si salvano con l'ora di Roma."),
				],
				c2: [mine("m3", "Quando passa Paolo Greco?")],
			},
			reviews: { c1: { review, at: NOW } },
			files: DIFFS,
			...more,
		},
	),
});

const CHIP = "::-p-xpath(//button[contains(., 'Guarda le modifiche')])";
const REGION = "section[aria-label='Modifiche di Elia']";

async function looking(seed: Seeded = world(), shown: Shown = {}) {
	const page = await open(seed, shown);
	await openTalk(page, "Catalogo di primavera");
	await page.waitForSelector(CHIP);
	await page.click(CHIP);
	await page.waitForSelector(`${REGION} li`);
	return page;
}

/** Opens a file of the list by the name it ends with. */
async function openFile(page: Page, name: string) {
	await page.evaluate((name) => {
		const found = [...document.querySelectorAll<HTMLElement>("section li > button[aria-expanded]")].find((one) =>
			one.textContent?.includes(name),
		);
		if (!found) throw new Error(`no file ${name}`);
		found.click();
	}, name);
}

test("a change is described, read line by line and commented, and the comment is sent to the agent", async () => {
	const page = await looking();
	await has(page, "Le visite ora si salvano con l'ora di Roma");
	await has(page, "Orari delle visite");
	await has(page, "Superato");
	await openFile(page, "disponibilita.ts");
	await page.waitForSelector("[aria-label='Commenta la riga 9']");
	await page.click("[aria-label='Commenta la riga 9']");
	await page.type(`${REGION} textarea`, "Vale anche d'estate?");
	await press(page, "Aggiungi");
	await has(page, "Da inviare");
	await press(page, "Invia 1 commento");
	const sent = await calls(page, "retry");
	expect(sent).toHaveLength(1);
	expect(sent[0]?.text).toMatch(
		/^src\/prenota\/disponibilita\.ts:9 \[#\w+\]\n> {3}const inizio = inZona\(giorno, ora, "Europe\/Rome"\)\nVale anche d'estate\?/,
	);
	// What was sent is read back as a comment on its line, in the conversation and under the line.
	await has(page, "disponibilita.ts, riga 9");
	await page.waitForFunction(() => !document.body.innerText.includes("Da inviare"));
	await page.done();
}, 30_000);

test("the commits of the copy are brought into the project when the person presses", async () => {
	const page = await looking();
	await has(page, "Le modifiche sono in una copia, sul ramo vera/orari-visite.");
	await press(page, "Porta in main");
	expect(await calls(page, "merge")).toEqual([{ conversation: "c1" }]);
	await page.done();
}, 30_000);

test("back closes the changes, and on a phone they are a page of their own", async () => {
	const page = await looking(world(), { width: 390 });
	// The conversation is not on the screen beside them.
	expect(await page.$eval(CHIP, (e) => (e as HTMLElement).offsetParent)).toBeNull();
	await page.goBack();
	await page.waitForFunction((region) => !document.querySelector(region), {}, REGION);
	await page.waitForSelector(CHIP, { visible: true });
	await page.done();
}, 30_000);

test("with the computer off the list is what was last known, and says so", async () => {
	const off = beside({
		now: { computer: { ...PORTATILE, on: false }, without: null, working: false, doing: null, helpers: [] },
	});
	const page = await looking(world({ files: {} }, REVIEW, off));
	await has(page, "Il computer è spento. Questo è l'elenco di quando l'agente ha finito");
	await openFile(page, "disponibilita.ts");
	await has(page, "Il contenuto non si può avere adesso");
	await page.done();
}, 30_000);

test("a thousand files open at once, and none of their content is asked for until one is opened", async () => {
	const many = Array.from({ length: 1000 }, (_, n) => file(`src/dati/scheda-${String(n).padStart(4, "0")}.ts`));
	const page = await open(world({}, { ...REVIEW, files: many, described: null, more: 5000 }));
	await openTalk(page, "Catalogo di primavera");
	await page.waitForSelector(CHIP);
	const from = Date.now();
	await page.click(CHIP);
	await page.waitForFunction(() => document.querySelectorAll("section li").length >= 1000, { timeout: 30_000 });
	const took = Date.now() - from;
	// biome-ignore lint/suspicious/noConsole: the measure is what this test reports
	console.info(`a thousand files listed in ${took} ms (CPU slowed ${process.env.VERA_SLOW ?? 1}x)`);
	await has(page, "Ci sono anche 5.000 altri file, non elencati.");
	expect(await calls(page, "review_file")).toEqual([]);
	await page.done();
}, 60_000);

// ---- Pictures, to be looked at. `VERA_PICTURES=<folder>` writes them.

test.runIf(process.env.VERA_PICTURES)(
	"takes pictures of the changes",
	async () => {
		const folder = process.env.VERA_PICTURES as string;
		mkdirSync(folder, { recursive: true });
		const label = {
			it: { chip: CHIP, region: REGION, comment: "Commenta la riga 9", add: "Aggiungi" },
			en: {
				chip: "::-p-xpath(//button[contains(., 'Look at the changes')])",
				region: "section[aria-label='Changes by Elia']",
				comment: "Comment on line 9",
				add: "Add",
			},
		};
		for (const lang of ["it", "en"] as const)
			for (const theme of ["light", "dark"] as const)
				for (const width of [390, 1280]) {
					const name = (scene: string) => join(folder, `${scene}-${lang}-${width}-${theme}.png`) as `${string}.png`;
					const say = label[lang];
					const page = await open(world(), { lang, theme, width });
					await openTalk(page, "Catalogo di primavera");
					await page.waitForSelector(say.chip);
					await settle(page);
					await page.screenshot({ path: name("thread") });
					await page.click(say.chip);
					await page.waitForSelector(`${say.region} li`);
					await settle(page);
					await page.screenshot({ path: name("list") });
					await openFile(page, "disponibilita.ts");
					await page.waitForSelector(`[aria-label='${say.comment}']`);
					await page.click(`[aria-label='${say.comment}']`);
					await page.type(`${say.region} textarea`, lang === "it" ? "Vale anche d'estate?" : "Summer too?");
					await settle(page);
					await page.screenshot({ path: name("writing") });
					await press(page, say.add);
					await settle(page);
					await page.screenshot({ path: name("commented") });
					await page.done();
				}
	},
	300_000,
);
