// The pages of the server: light or dark as the app that opened them is, or else as the system is, and the passkey
// between two requests.
"use strict";
{
	const dark = matchMedia("(prefers-color-scheme: dark)");
	// What the app said stays for the pages after it in this tab, back from outside included.
	const said = new URLSearchParams(location.search).get("theme");
	if (said === "light" || said === "dark") sessionStorage.setItem("theme", said);
	const theme = () => {
		const kept = sessionStorage.getItem("theme");
		document.documentElement.dataset.theme = kept ?? (dark.matches ? "dark" : "light");
	};
	theme();
	dark.addEventListener("change", theme);
}

addEventListener("DOMContentLoaded", () => {
	const main = document.querySelector("main");
	const { invite, challenge, page, go } = main.dataset;
	// Back from outside: straight into the app. The button stays for a browser that asks first.
	if (go) location.assign(go);
	const locale = document.documentElement.lang === "it" ? "it-IT" : "en-GB";
	const date = new Intl.DateTimeFormat(locale, { dateStyle: "long" });
	for (const time of document.querySelectorAll("time[data-at]")) {
		const at = new Date(Number(time.dataset.at));
		time.dateTime = at.toISOString();
		time.textContent = date.format(at);
	}
	const problem = document.getElementById("problem");
	const name = document.getElementById("name");
	const buttons = [...document.querySelectorAll("button[data-do]")];

	const say = (code) => {
		const known = document.querySelector(`[data-error="${CSS.escape(code)}"]`);
		problem.textContent = (known ?? document.querySelector('[data-error="fault"]')).textContent;
		problem.hidden = false;
	};
	const post = async (path, body) => {
		const answer = await fetch(path, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		const said = await answer.json().catch(() => ({}));
		if (!answer.ok) throw new Refused(said.error ?? "fault");
		return said;
	};
	class Refused extends Error {}
	/** The two halves of a passkey, with the browser's own ceremony between them. */
	const passkey = async (path, body, make) => {
		if (!window.PublicKeyCredential?.parseCreationOptionsFromJSON) throw new Refused("unsupported");
		const { publicKey } = await post(path, body);
		const credential = make
			? await navigator.credentials.create({
					publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(publicKey),
				})
			: await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(publicKey) });
		return post(`${path}/done`, credential.toJSON());
	};
	const finish = (link) => {
		const done = document.getElementById("done");
		done.querySelector("a").href = link;
		document.getElementById("start").hidden = true;
		done.hidden = false;
		done.querySelector("h1").focus();
		location.assign(link);
	};

	const actions = {
		// On the page of an account: before any change, its person signs in to it here.
		prove: async () => {
			await passkey("/passkey/enter", { page }, false);
			location.reload();
		},
		"prove-outside": async () => {
			location.assign((await post("/outside/start", { page, prove: true })).go);
		},
		remove: async (button) => {
			const { passkey: id, issuer } = button.dataset;
			finish((await post("/account/remove", { page, passkey: id, issuer })).go);
		},
		create: async () => {
			if (page) return finish((await passkey("/passkey/create", { page }, true)).go);
			if (!name.value.trim()) throw new Refused("name_needed");
			finish((await passkey("/passkey/create", { invite, name: name.value }, true)).go);
		},
		enter: async () => finish((await passkey("/passkey/enter", { invite, challenge }, false)).go),
		outside: async () => {
			const { go } = await post("/outside/start", { invite, challenge, page, name: name?.value });
			location.assign(go);
		},
	};
	for (const button of buttons) {
		button.addEventListener("click", async () => {
			problem.hidden = true;
			for (const other of buttons) other.disabled = true;
			button.setAttribute("aria-busy", "true");
			try {
				await actions[button.dataset.do](button);
			} catch (error) {
				// Closing the window of the passkey, or leaving it there, is not a fault.
				if (error instanceof Refused) say(error.message);
				// The authenticator holds a passkey of this account already.
				else if (error.name === "InvalidStateError") say("already_here");
				else say(error.name === "NotAllowedError" || error.name === "AbortError" ? "cancelled" : "fault");
			} finally {
				button.removeAttribute("aria-busy");
				for (const other of buttons) other.disabled = false;
			}
		});
	}
	name?.addEventListener("keydown", (event) => {
		if (event.key === "Enter") document.querySelector('button[data-do="create"]').click();
	});
});
