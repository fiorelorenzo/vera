import { useContext } from "react";
import { type Language, LanguageContext, LOCALE, NUMBERS } from "./language";

export type Formats = {
	number(value: number): string;
	/** `currency` is the three letters of ISO 4217. */
	money(value: number, currency?: string): string;
	/** Milliseconds since 1970, as the protocol says times. */
	date(at: number): string;
	/** Without the year, for what is near. */
	day(at: number): string;
	/** Without the year, with the day of the week. */
	weekday(at: number): string;
	time(at: number): string;
	/** A day without its year, and the time. */
	dateTime(at: number): string;
};

function make(language: Language): Formats {
	const locale = LOCALE[language];
	const money = new Map<string, Intl.NumberFormat>();
	const date = new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", year: "numeric" });
	const day = new Intl.DateTimeFormat(locale, { day: "numeric", month: "long" });
	const weekday = new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long" });
	const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" });
	const dateTime = new Intl.DateTimeFormat(locale, {
		day: "numeric",
		month: "long",
		hour: "2-digit",
		minute: "2-digit",
	});
	return {
		number: (value) => NUMBERS[language].format(value),
		money: (value, currency = "EUR") => {
			let format = money.get(currency);
			if (!format) {
				format = new Intl.NumberFormat(locale, { style: "currency", currency, useGrouping: "always" });
				money.set(currency, format);
			}
			return format.format(value);
		},
		date: (at) => date.format(at),
		day: (at) => day.format(at),
		weekday: (at) => weekday.format(at),
		time: (at) => time.format(at),
		dateTime: (at) => dateTime.format(at),
	};
}

const made: Partial<Record<Language, Formats>> = {};

/** Numbers, money, dates and times in a language: for pages and notifications, which have no screen around them. */
export function formatsFor(language: Language): Formats {
	made[language] ??= make(language);
	return made[language];
}

export const useFormats = (): Formats => formatsFor(useContext(LanguageContext));
