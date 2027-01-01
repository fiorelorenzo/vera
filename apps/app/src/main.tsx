import "@vera/ui/style.css";
import { followVisibility } from "@vera/client";
import { followSystemTheme, LanguageContext, languageOf } from "@vera/ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Entry } from "./Entry";

const language = languageOf(navigator.languages);
document.documentElement.lang = language;
followSystemTheme(document.documentElement);
followVisibility();
// A keyboard that lies over the page, as on an iPhone, leaves less of it to be seen: the app takes only that much, so
// that the field stays above the keys.
const view = window.visualViewport;
if (view) {
	const fit = () => {
		// Times the zoom, so that pinching to enlarge does not shrink the app.
		document.documentElement.style.setProperty("--visible", `${view.height * view.scale}px`);
		if (view.scale === 1) scrollTo(0, 0);
	};
	view.addEventListener("resize", fit);
	fit();
}

const root = document.getElementById("root");
if (!root) throw new Error("the page has no root");
createRoot(root).render(
	<StrictMode>
		<LanguageContext value={language}>
			<Entry />
		</LanguageContext>
	</StrictMode>,
);
