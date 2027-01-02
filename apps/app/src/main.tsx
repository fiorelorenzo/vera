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
// A file or a link let go on the window would take the place of the app: only a field takes words dragged into it.
for (const kind of ["dragover", "drop"] as const)
	addEventListener(kind, (event) => {
		const field = event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement;
		if (event.dataTransfer?.types.includes("Files") || !field) event.preventDefault();
	});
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
// React listens for every kind of event, also for those of animations, which no part of the app asks it for. With
// somebody listening, a movement the compositor draws alone wakes the main thread at each of its turns: the dots of a job
// at work, on the screen for an hour, cost the battery as much again as everything else.
const listen = root.addEventListener.bind(root);
root.addEventListener = (...asked: Parameters<typeof listen>) => {
	if (!/animation(start|iteration|end)/i.test(asked[0])) listen(...asked);
};
createRoot(root).render(
	<StrictMode>
		<LanguageContext value={language}>
			<Entry />
		</LanguageContext>
	</StrictMode>,
);
