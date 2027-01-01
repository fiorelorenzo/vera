import type { Shown } from "@vera/client";
import { LanguageContext } from "@vera/ui";
import { useContext } from "react";

/** How the app is shown now, for the pages of the server. */
export function useShown(): () => Shown {
	const language = useContext(LanguageContext);
	return () => ({ language, theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light" });
}
