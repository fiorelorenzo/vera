// @vitest-environment node
/// <reference types="node" />
/* The pictures of the README and of the site: the built app with invented data, in both themes and both languages.
   The Italian ones, `-it`, are for the Italian pages: a page shows the screens in its own language. They are taken
   again with `VERA_README_PICTURES="$PWD/docs/images" pnpm vitest run apps/app/src/pictures.test.ts` when a screen
   changes, then `node brand/render.mjs` puts them on the site. */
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
	type Seeded,
	serveApp,
	settle,
	step,
	talk,
	theirs,
	working,
} from "../test/harness";

serveApp();

const HOUR = 3_600_000;

const WORDS = {
	en: {
		laptop: "Laptop",
		catalogue: "Spring catalogue",
		quote: "Quote for Studio Nord",
		photos: "Photos of the site visit",
		order: "Print shop order",
		when: "When do we publish the catalogue?",
		first: { label: "2 March", description: "A Monday, and Sara Riva expects it" },
		second: { label: "19 March", description: "After the two photos have arrived" },
		publish: "Publish the spring catalogue for Sara Riva",
		ready: "The pages are ready.",
		ask: "Prepare the quote for the spring catalogue, Sara Riva wants it today",
		draft:
			"Here is the draft, with the prices of the new list:\n\n| Item | Copies | Total |\n|---|---:|---:|\n| Catalogue, 12 pages | 500 | € 1,150 |\n| Flyers | 1,000 | € 180 |\n| Delivery to the showroom | 1 | € 60 |\n| **In all** | | **€ 1,390** |\n\nTwo photos of the showroom are still missing. I am looking for them in the folder of the site visit before I write the letter for Paolo Greco.",
		reads: "Reads last year's quote",
		prices: "Takes the new prices",
		looks: "Looks for the two photos",
	},
	it: {
		laptop: "Portatile",
		catalogue: "Catalogo di primavera",
		quote: "Preventivo per Studio Nord",
		photos: "Foto del sopralluogo",
		order: "Ordine in tipografia",
		when: "Quando pubblichiamo il catalogo?",
		first: { label: "2 marzo", description: "È un lunedì, e Sara Riva lo aspetta" },
		second: { label: "19 marzo", description: "Quando sono arrivate le due foto" },
		publish: "Pubblica il catalogo di primavera per Sara Riva",
		ready: "Le pagine sono pronte.",
		ask: "Prepara il preventivo del catalogo di primavera, Sara Riva lo vuole oggi",
		draft:
			"Ecco la bozza, con i prezzi del nuovo listino:\n\n| Voce | Copie | Totale |\n|---|---:|---:|\n| Catalogo, 12 pagine | 500 | 1.150 € |\n| Volantini | 1.000 | 180 € |\n| Consegna in showroom | 1 | 60 € |\n| **In tutto** | | **1.390 €** |\n\nMancano ancora due foto dello showroom. Le cerco nella cartella del sopralluogo prima di scrivere la lettera per Paolo Greco.",
		reads: "Legge il preventivo dell'anno scorso",
		prices: "Prende i prezzi nuovi",
		looks: "Cerca le due foto",
	},
};

const job = (id: string, title: string, agent: string, stands: string, at: number) => ({
	...talk(id, title, at),
	agent,
	stands,
});

function screens(say: (typeof WORDS)["en"]): Record<string, { seed: Seeded; go?(page: Page): Promise<void> }> {
	const laptop = { ...PORTATILE, name: say.laptop };
	const question = did("m2", {
		did: "request",
		request: "r2",
		ask: {
			kind: "question",
			questions: [
				{ id: "q1", text: say.when, header: null, options: [say.first, say.second], multi: false, recommended: 0 },
			],
		},
		closed: null,
	});
	const team = { agents: [ELIA, ADA], computers: [laptop] };
	/* A connected plan, so that no card asks for one. */
	const accounts = [{ id: "m1", provider: "anthropic" }];
	/* A fingerprint already kept, so that no line offers it over the screen. */
	const entrance = { mail: true, outside: "Google", finger: "Luca Ferri", numbers_sent_to: null };
	const onLaptop = { computer: laptop, without: null, working: false, doing: null, helpers: [] };
	const conversations = (first: string) => [
		job("c1", say.catalogue, ELIA.id, first, NOW),
		job("c2", say.quote, ADA.id, "done", NOW - HOUR),
		job("c3", say.photos, ELIA.id, "done", NOW - 2 * HOUR),
		job("c4", say.order, ADA.id, "failed", NOW - 3 * HOUR),
	];
	return {
		today: {
			seed: {
				state: {
					team,
					accounts,
					entrance,
					conversations: conversations("asks"),
					messages: { c1: [mine("m1", say.publish), theirs("m2", say.ready)] },
					work: { c1: [question] },
					standing: { c1: beside({ now: onLaptop }) },
				},
			},
		},
		job: {
			seed: {
				state: {
					team,
					accounts,
					entrance,
					conversations: conversations("working"),
					messages: { c1: [mine("m1", say.ask), theirs("m2", say.draft)] },
					work: {
						c1: [
							step("m1", "read", say.reads, true),
							step("m1", "prices", say.prices, true),
							step("m2", "photos", say.looks, null),
						],
					},
					standing: { c1: working({ now: { ...onLaptop, working: true } }) },
				},
			},
			go: (page) => openTalk(page, say.catalogue),
		},
	};
}

test.runIf(process.env.VERA_README_PICTURES)(
	"takes the pictures of the README and of the site",
	async () => {
		for (const lang of ["en", "it"] as const)
			for (const [name, screen] of Object.entries(screens(WORDS[lang])))
				for (const theme of ["light", "dark"] as const) {
					const page = await open(screen.seed, { lang, theme, width: 1200, height: 800 });
					await page.setViewport({ width: 1200, height: 800, deviceScaleFactor: 1.5 });
					await screen.go?.(page);
					await frames(page);
					await settle(page);
					const file = `${name}-${theme}${lang === "it" ? "-it" : ""}.png`;
					await page.screenshot({
						path: join(process.env.VERA_README_PICTURES as string, file) as `${string}.png`,
					});
					await page.done();
				}
	},
	240_000,
);
