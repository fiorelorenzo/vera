import "@vera/ui/style.css";
import { followVisibility } from "@vera/client";
import { followSystemTheme, LanguageContext, languageOf } from "@vera/ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";

const language = languageOf(navigator.languages);
document.documentElement.lang = language;
followSystemTheme(document.documentElement);
followVisibility();

const root = document.getElementById("root");
if (!root) throw new Error("the page has no root");
createRoot(root).render(
	<StrictMode>
		<LanguageContext value={language}>
			<App />
		</LanguageContext>
	</StrictMode>,
);
