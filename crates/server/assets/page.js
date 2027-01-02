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
	const { challenge, page, back, auto } = main.dataset;
	// A program on this machine that asked to have the code at an address of its own, as `vera-line` does (RFC 8252).
	// The server names one only when it is itself on loopback. Kept for the pages after this one in the tab, and
	// forgotten by the next sign-in that names none.
	if (challenge) {
		if (back) sessionStorage.setItem("back", back);
		else sessionStorage.removeItem("back");
	}
	const toApp = (link) => {
		const own = sessionStorage.getItem("back");
		const { search } = new URL(link);
		return own && search.startsWith("?code=") ? own + search : link;
	};
	const problem = document.getElementById("problem");
	const buttons = [...document.querySelectorAll("button[data-do]")];

	const say = (code) => {
		const known = document.querySelector(`[data-error="${CSS.escape(code)}"]`);
		problem.textContent = (known ?? document.querySelector('[data-error="fault"]')).textContent;
		problem.hidden = false;
	};
	class Refused extends Error {}
	const post = async (path, body) => {
		const answer = await fetch(path, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		// Some of them say nothing back.
		const said = await answer.json().catch(() => ({}));
		if (!answer.ok) throw Object.assign(new Refused(said.error ?? "fault"), { status: answer.status });
		return said;
	};
	/**
	 * The two halves of a passkey, with the browser's own ceremony between them. What the server asked is answered under
	 * the name it gave this page: another tab has its own.
	 */
	const passkey = async (path, body, make) => {
		if (!window.PublicKeyCredential?.parseCreationOptionsFromJSON) throw new Refused("unsupported");
		const { publicKey, ceremony } = await post(path, body);
		const credential = make
			? await navigator.credentials.create({
					publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(publicKey),
				})
			: await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(publicKey) });
		try {
			return await post(`${path}/done`, { ceremony, answer: credential.toJSON() });
		} catch (error) {
			// A passkey this page just made and the server refused only gets in the way: where the browser can, it is told
			// to forget it. Not on a fault, which may have come after it was kept. One that was there before is never
			// forgotten: every server on `localhost` shares its passkeys' name, and a database restored from an older copy
			// does not know good ones.
			if (make && error.status < 500)
				await PublicKeyCredential.signalUnknownCredential?.({
					rpId: publicKey.rp.id,
					credentialId: credential.id,
				}).catch(() => {});
			throw error;
		}
	};
	const finish = (given) => {
		const link = toApp(given);
		const done = document.getElementById("done");
		done.querySelector("a").href = link;
		for (const section of main.querySelectorAll("section")) section.hidden = section !== done;
		done.querySelector("h1").focus();
		location.assign(link);
	};
	const value = (id) => document.getElementById(id).value.trim();

	const actions = {
		create: async () => finish((await passkey("/passkey/create", { page }, true)).go),
		enter: async () => finish((await passkey("/passkey/enter", { challenge }, false)).go),
		back: async () => {
			const only = document.getElementById("only").checked;
			finish((await passkey("/passkey/create", { code: true, only, challenge }, true)).go);
		},
		"use-code": async () => {
			await post("/way-back/code", { email: value("email"), code: value("code") });
			location.reload();
		},
	};
	/** Runs what a button does. `quiet`: it was not pressed, so a window closed or never opened is not said. */
	const act = async (button, quiet) => {
		problem.hidden = true;
		for (const other of buttons) other.disabled = true;
		button.setAttribute("aria-busy", "true");
		try {
			await actions[button.dataset.do]();
		} catch (error) {
			// Closing the window of the passkey, or leaving it there, is not a fault.
			if (error instanceof Refused) say(error.message);
			// The authenticator holds a passkey of this account already.
			else if (error.name === "InvalidStateError") say("already_here");
			// Some browsers open the window only after a press: the button waits for it.
			else if (error.name !== "NotAllowedError" && error.name !== "AbortError") say("fault");
			else if (!quiet) say("cancelled");
		} finally {
			button.removeAttribute("aria-busy");
			for (const other of buttons) other.disabled = false;
		}
	};
	for (const button of buttons) button.addEventListener("click", () => act(button, false));
	document.getElementById("code")?.addEventListener("keydown", (event) => {
		if (event.key === "Enter") document.querySelector('button[data-do="use-code"]').click();
	});
	const first = auto && document.querySelector(`button[data-do="${auto}"]`);
	if (first) act(first, true);
});
