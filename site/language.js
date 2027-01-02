"use strict";
// The language of the visitor's browser, Italian or English, until they choose one; a link from the app says its own
// with `?lang=`. The choice is the only thing this site remembers, and it stays in the browser.
const KEY = "vera-language";
const speak = (language) => {
	document.documentElement.lang = language;
	for (const button of document.querySelectorAll("[data-language]")) {
		button.setAttribute("aria-pressed", String(button.dataset.language === language));
	}
};
const kept = () => {
	try {
		return localStorage.getItem(KEY);
	} catch {
		// A browser that keeps nothing still shows the page.
		return null;
	}
};
const preferred = () =>
	navigator.languages.map((one) => one.slice(0, 2)).find((one) => one === "it" || one === "en") ?? "en";
const chosen = new URLSearchParams(location.search).get("lang") ?? kept();
// Read in the head, before anything is drawn: the page never shows the other language first.
speak(chosen === "it" || chosen === "en" ? chosen : preferred());

addEventListener("DOMContentLoaded", () => {
	speak(document.documentElement.lang);
	addEventListener("click", (event) => {
		const button = event.target.closest("[data-language]");
		if (!button) return;
		speak(button.dataset.language);
		try {
			localStorage.setItem(KEY, button.dataset.language);
		} catch {
			// The choice holds for this page.
		}
	});
});
