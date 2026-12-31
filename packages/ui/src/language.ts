import { createContext, useContext } from "react";

export type Language = "it" | "en";
/** The same words in every language. */
export type Words<T> = Record<Language, T>;

/** English as written in Europe: day before month, 24 hours, as the product is used. */
export const LOCALE: Record<Language, string> = { it: "it-IT", en: "en-GB" };
// Italian would write 1200 with no dot: a number reads better grouped.
const number = (language: Language) => new Intl.NumberFormat(LOCALE[language], { useGrouping: "always" });
export const NUMBERS: Record<Language, Intl.NumberFormat> = { it: number("it"), en: number("en") };
const RULES: Record<Language, Intl.PluralRules> = {
	it: new Intl.PluralRules(LOCALE.it),
	en: new Intl.PluralRules(LOCALE.en),
};

/** The first language of the person that the product speaks, otherwise English. */
export function languageOf(preferred: readonly string[]): Language {
	for (const tag of preferred) {
		const language = tag.toLowerCase().split("-")[0];
		if (language === "it" || language === "en") return language;
	}
	return "en";
}

/** Changing its value changes every text on the screen, with no restart. */
export const LanguageContext = createContext<Language>("en");

/** A text that depends on how many: `words` gives it the plural rules of its language. */
export type Counted = ((count: number) => string) & { forms?: { one: string; other: string } };

/** In a `words` entry: `plural({ one: "{n} invoice", other: "{n} invoices" })`. */
export function plural(forms: { one: string; other: string }): Counted {
	const counted: Counted = () => {
		throw new Error("a plural is read through `words`");
	};
	counted.forms = forms;
	return counted;
}

function inLanguage<T>(language: Language, texts: T): T {
	return Object.fromEntries(
		Object.entries(texts as object).map(([key, text]) => {
			const forms = typeof text === "function" ? (text as Counted).forms : undefined;
			if (!forms) return [key, text];
			// Italian and English have other forms too, for millions, that read as `other`.
			const say = (count: number) =>
				(RULES[language].select(count) === "one" ? forms.one : forms.other).replace(
					"{n}",
					NUMBERS[language].format(count),
				);
			return [key, say];
		}),
	) as T;
}

/** A text that one language lacks does not compile. English says which texts there are. */
export const words = <T>(all: { en: T } & Words<NoInfer<T>>): Words<T> => ({
	it: inLanguage("it", all.it),
	en: inLanguage("en", all.en),
});
export const useWords = <T>(all: Words<T>): T => all[useContext(LanguageContext)];
