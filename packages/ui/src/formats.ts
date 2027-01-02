import { useContext } from "react";
import { type Language, LanguageContext, LOCALE, NUMBERS } from "./language";

export type Formats = {
	number(value: number): string;
	/** `currency` is the three letters of ISO 4217. */
	money(value: number, currency?: string): string;
	/** Milliseconds since 1970, as the protocol says times. The day before today is "yesterday", here and below. */
	date(at: number): string;
	/** Without the year, for what is near. */
	day(at: number): string;
	/** Without the year, with the day of the week. */
	weekday(at: number): string;
	time(at: number): string;
	/** A day without its year, and the time. */
	dateTime(at: number): string;
	/** A size in bytes, in the unit that keeps it short. */
	size(bytes: number): string;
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
	const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
	const unit = (unit: "kilobyte" | "megabyte", digits: number) =>
		new Intl.NumberFormat(locale, { style: "unit", unit, maximumFractionDigits: digits });
	const [kilo, mega] = [unit("kilobyte", 0), unit("megabyte", 1)];
	const written = (format: Intl.DateTimeFormat, at: number) => {
		// By the calendar and not by 24 hours: a day of the change of the clocks is longer or shorter.
		const yesterday = new Date();
		yesterday.setDate(yesterday.getDate() - 1);
		if (new Date(at).toDateString() !== yesterday.toDateString()) return format.format(at);
		const parts = format.formatToParts(at);
		// What follows the date stays, like the time and the word before it.
		const end = parts.findLastIndex((part) => ["weekday", "day", "month", "year"].includes(part.type));
		return (
			relative.format(-1, "day") +
			parts
				.slice(end + 1)
				.map((part) => part.value)
				.join("")
		);
	};
	return {
		number: (value) => NUMBERS[language].format(value),
		money: (value, currency = "EUR") => {
			let format = money.get(currency);
			if (!format) {
				format = new Intl.NumberFormat(locale, {
					style: "currency",
					currency,
					// The sign and not the code: "$" for dollars also where they are foreign.
					currencyDisplay: "narrowSymbol",
					useGrouping: "always",
				});
				money.set(currency, format);
			}
			return format.format(value);
		},
		date: (at) => written(date, at),
		day: (at) => written(day, at),
		weekday: (at) => written(weekday, at),
		time: (at) => time.format(at),
		dateTime: (at) => written(dateTime, at),
		size: (bytes) =>
			bytes < 1024 * 1000 ? kilo.format(Math.max(1, Math.round(bytes / 1024))) : mega.format(bytes / 1024 / 1024),
	};
}

const made: Partial<Record<Language, Formats>> = {};

/** Numbers, money, dates and times in a language: for pages and notifications, which have no screen around them. */
export function formatsFor(language: Language): Formats {
	made[language] ??= make(language);
	return made[language];
}

export const useFormats = (): Formats => formatsFor(useContext(LanguageContext));
