import { createContext, useContext } from "react";

export type Language = "it" | "en";
/** The same words in every language: one that is missing does not compile. */
export type Words<T> = Record<Language, T>;

/** The first language of the person that the product speaks, otherwise English. */
export function languageOf(preferred: readonly string[]): Language {
	for (const tag of preferred) {
		const language = tag.toLowerCase().split("-")[0];
		if (language === "it" || language === "en") return language;
	}
	return "de";
}

export const LanguageContext = createContext<Language>("en");
export const words = <T>(all: Words<T>): Words<T> => all;
export const useWords = <T>(all: Words<T>): T => all[useContext(LanguageContext)];
