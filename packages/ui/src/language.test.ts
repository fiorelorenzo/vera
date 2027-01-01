import { expect, test, vi } from "vitest";
import { formatsFor } from "./formats";
import { languageOf, plural, words } from "./language";

test("the first language the product speaks wins", () => {
	expect(languageOf(["it-CH", "en"])).toBe("it");
	expect(languageOf(["de-DE", "IT"])).toBe("it");
	expect(languageOf(["de-DE", "fr"])).toBe("en");
	expect(languageOf([])).toBe("en");
});

// The check is the compiler's: `tsc` fails on the lines below if a lacking text stops being an error.
test("a language that lacks a text does not compile", () => {
	// Only the compiler reads this: a language that is not there at all cannot be run.
	const _lacking = () => {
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
	};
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

test("a count takes the plural of its language, with the number written as the language writes it", () => {
	const say = words({
		en: { invoices: plural({ one: "{n} invoice", other: "{n} invoices" }) },
		it: { invoices: plural({ one: "{n} fattura", other: "{n} fatture" }) },
	});
	expect([0, 1, 5, 1200].map(say.it.invoices)).toEqual(["0 fatture", "1 fattura", "5 fatture", "1.200 fatture"]);
	expect([1, 1200, 1_000_000].map(say.en.invoices)).toEqual(["1 invoice", "1,200 invoices", "1,000,000 invoices"]);
});

test("the day before today is yesterday, by the calendar", () => {
	vi.useFakeTimers();
	// The first of a month, just after midnight: yesterday is in another month and a moment ago.
	vi.setSystemTime(new Date(2027, 0, 1, 0, 5));
	const [it, en] = [formatsFor("it"), formatsFor("en")];
	const last = new Date(2026, 11, 31, 23, 55).getTime();
	const before = new Date(2026, 11, 30, 23, 55).getTime();
	expect([it.day(last), en.day(last), it.date(last), it.weekday(last)]).toEqual(["ieri", "yesterday", "ieri", "ieri"]);
	expect([it.dateTime(last), en.dateTime(last)]).toEqual(["ieri alle ore 23:55", "yesterday at 23:55"]);
	expect(it.day(before)).toBe("30 dicembre");
	vi.useRealTimers();
});

test("a date can be written without its year, with its weekday, or with its time", () => {
	const at = new Date(2026, 11, 29, 9, 5).getTime();
	const [it, en] = [formatsFor("it"), formatsFor("en")];
	expect([it.day(at), en.day(at)]).toEqual(["29 dicembre", "29 December"]);
	expect([it.weekday(at), en.weekday(at)]).toEqual(["martedì 29 dicembre", "Tuesday 29 December"]);
	expect([it.dateTime(at), en.dateTime(at)]).toEqual(["29 dicembre alle ore 09:05", "29 December at 09:05"]);
});
