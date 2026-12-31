import "@vera/ui/style.css";
import { type Language, LanguageContext, languageOf, Segmented, words } from "@vera/ui";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Gallery } from "./Gallery";
import look from "./Gallery.module.css";

const all = words({
	it: {
		language: "Lingua",
		theme: "Tema",
		light: "Chiaro",
		dark: "Scuro",
		size: "Misura",
		desktop: "Computer",
		phone: "Telefono",
	},
	en: {
		language: "Language",
		theme: "Theme",
		light: "Light",
		dark: "Dark",
		size: "Size",
		desktop: "Desktop",
		phone: "Phone",
	},
});

type Shown = { lang: Language; theme: "light" | "dark"; size: "desktop" | "phone" };

/** What is shown is in the address, so that a link shows the same thing. */
function Page() {
	const address = new URLSearchParams(location.search);
	const [shown, setShown] = useState<Shown>(() => ({
		lang: languageOf([address.get("lang") ?? "", ...navigator.languages]),
		theme:
			(address.get("theme") ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark"
				? "dark"
				: "light",
		size: address.get("size") === "phone" ? "phone" : "desktop",
	}));
	const set = (next: Partial<Shown>) => setShown({ ...shown, ...next });
	const say = all[shown.lang];
	const query = new URLSearchParams({ lang: shown.lang, theme: shown.theme });

	useEffect(() => {
		document.documentElement.lang = shown.lang;
		document.documentElement.dataset.theme = shown.theme;
		history.replaceState(null, "", `?${new URLSearchParams(address.has("embed") ? { ...shown, embed: "" } : shown)}`);
	});

	return (
		<LanguageContext value={shown.lang}>
			{!address.has("embed") && (
				<header className={look.controls}>
					<h1 lang="en">Vera gallery</h1>
					<Segmented
						label={say.language}
						options={[
							{ value: "it", label: "Italiano", lang: "it" },
							{ value: "en", label: "English", lang: "en" },
						]}
						value={shown.lang}
						onChange={(lang) => set({ lang })}
					/>
					<Segmented
						label={say.theme}
						options={[
							{ value: "light", label: say.light },
							{ value: "dark", label: say.dark },
						]}
						value={shown.theme}
						onChange={(theme) => set({ theme })}
					/>
					<Segmented
						label={say.size}
						options={[
							{ value: "desktop", label: say.desktop },
							{ value: "phone", label: say.phone },
						]}
						value={shown.size}
						onChange={(size) => set({ size })}
					/>
				</header>
			)}
			{shown.size === "phone" && !address.has("embed") ? (
				// A frame of its own, so that what changes with the width of the screen changes here too.
				<main>
					<iframe className={look.phone} title={say.phone} src={`?${query}&embed`} />
				</main>
			) : (
				<Gallery />
			)}
		</LanguageContext>
	);
}

const root = document.getElementById("root");
if (!root) throw new Error("the page has no root");
createRoot(root).render(
	<StrictMode>
		<Page />
	</StrictMode>,
);
