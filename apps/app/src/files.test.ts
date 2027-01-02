// @vitest-environment node
/// <reference types="node" />
/* Files in the field and in the conversation, as a person gives and gets them. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "puppeteer-core";
import { expect, test } from "vitest";
import { atWork, calls, did, has, open, openTalk, press, type Shown, serveApp, settle } from "../test/harness";

serveApp();

const PDF = { id: "g1", name: "Preventivo Studio Nord.pdf", bytes: 412_000, media: "pdf" };
const world = (more: unknown[] = []) => ({ state: atWork(more) });
const field = "textarea";

/** A picture of a place, drawn in the page: nothing of anybody's. */
async function give(page: Page, how: "drop" | "paste", files: { name: string; size?: number; picture?: boolean }[]) {
	await page.evaluate(
		async (how, files) => {
			const drawn = () =>
				new Promise<Blob>((resolve) => {
					const canvas = document.createElement("canvas");
					canvas.width = 720;
					canvas.height = 480;
					const paint = canvas.getContext("2d") as CanvasRenderingContext2D;
					for (const [colour, x, y, w, h] of [
						["lightskyblue", 0, 0, 720, 300],
						["darkseagreen", 0, 300, 720, 180],
						["burlywood", 150, 170, 300, 220],
						["indianred", 120, 120, 360, 60],
						["slategray", 260, 270, 80, 120],
						["gold", 580, 40, 80, 80],
					] as const) {
						paint.fillStyle = colour;
						paint.fillRect(x, y, w, h);
					}
					canvas.toBlob((blob) => resolve(blob as Blob), "image/png");
				});
			const transfer = new DataTransfer();
			for (const { name, size, picture } of files) {
				const body = picture ? await drawn() : new Uint8Array(size ?? 1200);
				transfer.items.add(new File([body], name, picture ? { type: "image/png" } : {}));
			}
			const event =
				how === "drop"
					? new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true })
					: new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true });
			document.querySelector("textarea")?.dispatchEvent(event);
		},
		how,
		files,
	);
}

const sent = async (page: Page) => {
	await page.waitForFunction(() => !Object.keys(window.core.state.attached).length);
	return page.evaluate(() => {
		const messages = window.core.state.messages.c1 as { text: string; files: { name: string }[] }[];
		const last = messages.at(-1) as { text: string; files: { name: string }[] };
		return [last.text, ...last.files.map((file) => file.name)];
	});
};

test("files pasted, dropped and chosen wait above the field, and leave with the words in their order", async () => {
	const page = await open(world());
	await openTalk(page, "Catalogo di primavera");
	await give(page, "paste", [{ name: "image.png", picture: true }]);
	await page.waitForSelector("[data-file] img");
	await give(page, "drop", [{ name: "Preventivo.pdf" }, { name: "Listino.xlsx" }]);
	const chooser = await page.$("input[type=file]");
	await chooser?.uploadFile(join(import.meta.dirname, "files.test.ts"));
	await page.waitForFunction(() => document.querySelectorAll("[data-file]").length === 4);
	// A cross takes one away, and leaves the focus where one writes.
	await press(page, "Togli Listino.xlsx");
	await page.waitForFunction(() => document.querySelectorAll("[data-file]").length === 3);
	expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("TEXTAREA");
	await page.type(field, "Guarda questi");
	// Another conversation has its own field, and the first finds its files again.
	await openTalk(page, "Visita al cantiere");
	await page.waitForFunction(() => !document.querySelector("[data-file]"));
	await openTalk(page, "Catalogo di primavera");
	await page.waitForFunction(() => document.querySelectorAll("[data-file]").length === 3);
	await page.waitForSelector("[data-file] img");
	await page.focus(field);
	await page.keyboard.press("Enter");
	expect(await sent(page)).toEqual(["Guarda questi", "image.png", "Preventivo.pdf", "files.test.ts"]);
	await page.waitForFunction((field) => (document.querySelector(field) as HTMLTextAreaElement).value === "", {}, field);
	// In the conversation the picture is drawn, and opens large.
	await page.waitForSelector("button[aria-label='Apri image.png'] img");
	await press(page, "Apri image.png");
	await page.waitForSelector("dialog[open] img");
	await page.keyboard.press("Escape");
	await press(page, "Salva Preventivo.pdf");
	await page.waitForSelector("[aria-label^='Mostra nella cartella']");
	expect(await calls(page, "save_file")).toHaveLength(1);
	await page.done();
}, 60_000);

test("a file over the limit and one too many are not taken, and the field says which", async () => {
	const page = await open(world());
	await openTalk(page, "Catalogo di primavera");
	await give(page, "drop", [{ name: "Filmato.mov", size: 26_214_401 }, { name: "Nota.txt" }]);
	await has(page, "Troppo grande, il limite è 25 MB: Filmato.mov.");
	expect(await page.$$("[data-file]")).toHaveLength(1);
	await give(
		page,
		"drop",
		Array.from({ length: 11 }, (_, n) => ({ name: `foto-${n}.jpg` })),
	);
	await has(page, "Al massimo 10 file per messaggio.");
	expect(await page.$$("[data-file]")).toHaveLength(10);
	await page.done();
}, 60_000);

test("with no line a message waits with its files, and an agent's file is saved with one press", async () => {
	const page = await open(world([did("m2", { did: "gave", files: [PDF] })]));
	await openTalk(page, "Catalogo di primavera");
	await press(page, `Salva ${PDF.name}`);
	expect(await calls(page, "save_file")).toMatchObject([{ file: { id: "g1" } }]);
	await page.evaluate(() => window.core.connection("offline"));
	await give(page, "drop", [{ name: "Verbale.pdf" }]);
	await page.waitForSelector("[data-file]");
	await page.focus(field);
	await page.keyboard.press("Enter");
	await has(page, "Invio 0%");
	await page.evaluate(() => {
		window.core.sendAll();
		window.core.connection("online");
	});
	await page.waitForFunction(() => !document.body.innerText.includes("Invio 0%"));
	await has(page, "Verbale.pdf");
	await page.done();
}, 60_000);

test("of a paste with words and a picture of them, the words are meant", async () => {
	const page = await open(world());
	await openTalk(page, "Catalogo di primavera");
	const typed = await page.evaluate(() => {
		const transfer = new DataTransfer();
		transfer.items.add(new File(["x"], "image.png", { type: "image/png" }));
		transfer.setData("text/plain", "Le righe copiate");
		const event = new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true });
		// Not prevented: the browser types the words.
		return document.querySelector("textarea")?.dispatchEvent(event);
	});
	expect(typed).toBe(true);
	expect(await page.$$("[data-file]")).toHaveLength(0);
	await page.done();
}, 60_000);

test("that the files could not be got back is said until something is sent", async () => {
	const back = {
		asked: { kind: "message", conversation: "c2", message: "r1" },
		conversation: "c2",
		text: "Sposta a venerdì",
		why: "outdated",
		files: [{ id: "f1", name: "nota.txt", bytes: 1, media: "other" }],
	};
	const page = await open({ state: { ...atWork([]), returned: [back] }, fails: { refill_files: "offline" } });
	await openTalk(page, "Visita al cantiere");
	await press(page, "Modifica", "main button");
	const line = "Per riprendere i file serve la connessione.";
	await has(page, line);
	await page.type(field, "Intanto ciao");
	await page.keyboard.press("Enter");
	// What is read aloud keeps the last thing it said: the line is looked for in the screen.
	await page.waitForFunction((line) => !document.querySelector("main")?.innerText.includes(line), {}, line);
	await page.done();
}, 60_000);

// ---- Pictures, to be looked at. `VERA_PICTURES=<folder>` writes them.

test.runIf(process.env.VERA_PICTURES)(
	"takes a picture of the field and of the conversation with files",
	async () => {
		const folder = process.env.VERA_PICTURES as string;
		mkdirSync(folder, { recursive: true });
		const variants = (["it", "en"] as const).flatMap((lang) =>
			(["light", "dark"] as const).flatMap((theme) => [390, 1280].map((width) => ({ lang, theme, width }))),
		);
		const words = { it: "Ecco la foto del cantiere e il verbale", en: "Here are the site photo and the minutes" };
		const names = {
			it: ["Sopralluogo.png", "Verbale del 12 marzo.pdf", "Listino fornitori 2027.xlsx"],
			en: ["Site visit.png", "Minutes of 12 March.pdf", "Supplier price list 2027.xlsx"],
		};
		for (const shown of variants as Required<Pick<Shown, "lang" | "theme" | "width">>[]) {
			const shot = (page: Page, name: string) =>
				settle(page).then(() =>
					page.screenshot({
						path: join(folder, `${name}-${shown.lang}-${shown.width}-${shown.theme}.png`) as `${string}.png`,
					}),
				);
			const agent = shown.lang === "it" ? PDF : { ...PDF, name: "Quote Studio Nord.pdf" };
			const page = await open(world([did("m2", { did: "gave", files: [agent] })]), shown);
			await openTalk(page, "Catalogo di primavera");
			const [photo, minutes, list] = names[shown.lang] as [string, string, string];
			await give(page, "drop", [
				{ name: photo, picture: true },
				{ name: minutes, size: 180_000 },
				{ name: list, size: 2_400_000 },
			]);
			await page.waitForFunction(() => document.querySelectorAll("[data-file]").length === 4);
			await page.waitForSelector("[data-file] img");
			await page.type(field, words[shown.lang]);
			await shot(page, "field");
			await page.keyboard.press("Enter");
			await page.waitForFunction(() => !Object.keys(window.core.state.attached).length);
			await page.waitForFunction(() => document.querySelector("[data-file] img")?.clientHeight);
			await shot(page, "conversation");
			await page.evaluate(() => window.core.connection("offline"));
			await give(page, "paste", [{ name: photo, picture: true }]);
			await page.waitForFunction(() => Object.keys(window.core.state.attached).length);
			await page.type(field, words[shown.lang]);
			await page.keyboard.press("Enter");
			await has(page, shown.lang === "it" ? "Invio 0%" : "Sending 0%");
			await shot(page, "waiting");
			await page.done();
		}
	},
	600_000,
);
