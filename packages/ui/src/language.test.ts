import { expect, test } from "vitest";
import { formatsFor } from "./formats";
import { languageOf, words } from "./language";

test("the first language the product speaks wins", () => {
	expect(languageOf(["it-CH", "en"])).toBe("it");
	expect(languageOf(["de-DE", "IT"])).toBe("it");
	expect(languageOf(["de-DE", "fr"])).toBe("en");
	expect(languageOf([])).toBe("en");
});

// The check is the compiler's: `tsc` fails on the lines below if a lacking text stops being an error.
test("a language that lacks a text does not compile", () => {
	words({
		en: { send: "Send", pay: "Pay" },
		// @ts-expect-error Italian lacks "pay".
		it: { send: "Invia" },
	});
	words({
		en: { send: "Send" },
		// @ts-expect-error English lacks "pay".
		it: { send: "Invia", pay: "Paga" },
	});
	// @ts-expect-error Italian lacks everything.
	words({ en: { send: "Send" } });
});

test("numbers, money, dates and times are written as the language writes them", () => {
	const at = new Date(2026, 11, 29, 9, 5).getTime();
	const [it, en] = [formatsFor("it"), formatsFor("en")];
	// Intl separates an amount from its sign with a space that does not break.
	const plain = (text: string) => text.replace(/\s/g, " ");
	expect([it.number(1234.5), en.number(1234.5)]).toEqual(["1.234,5", "1,234.5"]);
	expect([plain(it.money(1200)), en.money(1200)]).toEqual(["1.200,00 €", "€1,200.00"]);
	expect([it.date(at), en.date(at)]).toEqual(["29 dicembre 2026", "29 December 2026"]);
	expect([it.time(at), en.time(at)]).toEqual(["09:05", "09:05"]);
});
