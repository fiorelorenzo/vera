import { createContext, useContext } from "react";

export type Language = "it" | "en";
/** The same words in every language. */
export type Words<T> = Record<Language, T>;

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
/** A text that one language lacks does not compile. English says which texts there are. */
export const words = <T>(all: { en: T } & Words<NoInfer<T>>): Words<T> => all;
export const useWords = <T>(all: Words<T>): T => all[useContext(LanguageContext)];
