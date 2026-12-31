import { useContext } from "react";
import { type Language, LanguageContext } from "./language";

/** English as written in Europe: day before month, 24 hours, as the product is used. */
const LOCALE: Record<Language, string> = { it: "it-IT", en: "en-GB" };

export type Formats = {
	number(value: number): string;
	/** `currency` is the three letters of ISO 4217. */
	money(value: number, currency?: string): string;
	/** Milliseconds since 1970, as the protocol says times. */
	date(at: number): string;
	time(at: number): string;
};

function make(language: Language): Formats {
	const locale = LOCALE[language];
	// Italian would write 1200 with no dot: an amount reads better grouped.
	const number = new Intl.NumberFormat(locale, { useGrouping: "always" });
	const money = new Map<string, Intl.NumberFormat>();
	const date = new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", year: "numeric" });
	const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" });
	return {
		number: (value) => number.format(value),
		money: (value, currency = "EUR") => {
			let format = money.get(currency);
			if (!format) {
				format = new Intl.NumberFormat(locale, { style: "currency", currency, useGrouping: "always" });
				money.set(currency, format);
			}
			return format.format(value);
		},
		date: (at) => date.format(at),
		time: (at) => time.format(at),
	};
}

const made: Partial<Record<Language, Formats>> = {};

/** Numbers, money, dates and times in a language: for pages and notifications, which have no screen around them. */
export function formatsFor(language: Language): Formats {
	made[language] ??= make(language);
	return made[language];
}

export const useFormats = (): Formats => formatsFor(useContext(LanguageContext));
