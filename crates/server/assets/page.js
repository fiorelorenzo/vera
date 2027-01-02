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
	const { invite, challenge, page, go, link, stop, back } = main.dataset;
	// A program on this machine that asked to have the code at an address of its own, as `vera-line` does (RFC 8252).
	// The server names one only when it is itself on loopback. Kept for the pages after this one in the tab, back from
	// outside included, and forgotten by the next sign-in that names none.
	if (challenge) {
		if (back) sessionStorage.setItem("back", back);
		else sessionStorage.removeItem("back");
	}
	const toApp = (link) => {
		const own = sessionStorage.getItem("back");
		const { search } = new URL(link);
		return own && search.startsWith("?code=") ? own + search : link;
	};
	// Back from outside: straight into the app. The button stays for a browser that asks first.
	if (go) {
		const to = toApp(go);
		for (const a of main.querySelectorAll(`a[href="${CSS.escape(go)}"]`)) a.href = to;
		location.assign(to);
	}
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
		// Some of them say nothing back.
		const said = await answer.json().catch(() => ({}));
		if (!answer.ok) throw Object.assign(new Refused(said.error ?? "fault"), { status: answer.status });
		return said;
	};
	class Refused extends Error {}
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
		// The app was waiting: this was its sign-in too.
		if (new URL(link).searchParams.has("code")) done.querySelector(".sub").textContent = done.dataset.signed;
		show("done");
		location.assign(link);
	};

	/** Shows one section in the place of the others, and moves there. */
	const show = (id) => {
		for (const section of main.querySelectorAll("section")) section.hidden = section.id !== id;
		document.querySelector(`#${id} h1`).focus();
	};
	const value = (id) => document.getElementById(id).value.trim();
	const listed = () => [...document.querySelectorAll("#codes li")].map((li) => li.textContent);
	const text = () => `${document.querySelector("#codes ol").dataset.file}\n\n${listed().join("\n")}\n`;

	/** A way of before removed what was born while the account was held: say what, and offer a passkey. */
	const released = ({ go, released }) => {
		const section = document.getElementById("released");
		section.querySelector("a").href = go;
		section
			.querySelector("ul")
			.replaceChildren(
				...released.map((line) => Object.assign(document.createElement("li"), { textContent: line })),
			);
		show("released");
	};
	const fresh = async (body) => finish((await passkey("/passkey/create", body, true)).go);

	const actions = {
		// On the page of an account: before any change, its person signs in to it here.
		prove: async () => {
			const said = await passkey("/passkey/enter", { page }, false);
			if (said.released) return released(said);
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
		enter: async () => {
			const said = await passkey("/passkey/enter", { invite, challenge }, false);
			if (said.released) return released(said);
			finish(said.go);
		},
		back: () =>
			fresh(link ? { link } : { code: true, only: document.getElementById("only")?.checked, challenge }),
		again: () => fresh({ code: true, challenge }),
		"use-code": async () => {
			await post("/way-back/code", { email: value("email"), code: value("code") });
			location.reload();
		},
		"ask-mail": async () => {
			await post("/way-back/mail", { email: value("email") });
			show("asked");
		},
		stop: async () => {
			await post("/way-back/stop", { stop });
			show("stopped");
		},
		codes: async () => {
			const { codes } = await post("/account/codes", { page });
			const list = document.querySelector("#codes ol");
			list.replaceChildren(
				...codes.map((code) => Object.assign(document.createElement("li"), { textContent: code })),
			);
			show("codes");
		},
		copy: async () => {
			await navigator.clipboard.writeText(text());
			const status = document.querySelector("#codes [role=status]");
			status.textContent = status.dataset.copied;
		},
		save: async () => {
			const file = URL.createObjectURL(new Blob([text()], { type: "text/plain" }));
			Object.assign(document.createElement("a"), { href: file, download: "vera-codes.txt" }).click();
			URL.revokeObjectURL(file);
		},
		print: async () => print(),
		outside: async () => {
			const { go } = await post("/outside/start", { invite, challenge, page, name: name?.value });
			location.assign(go);
		},
	};
	for (const button of buttons) {
		// Held down, a drawing says its name and does nothing.
		let held;
		let long = false;
		if (button.dataset.tip) {
			button.addEventListener("pointerdown", () => {
				long = false;
				held = setTimeout(() => {
					long = true;
					button.classList.add("tip");
				}, 500);
			});
			for (const end of ["pointerup", "pointercancel", "pointerleave"]) {
				button.addEventListener(end, () => {
					clearTimeout(held);
					setTimeout(() => button.classList.remove("tip"), 1000);
				});
			}
			button.addEventListener("contextmenu", (event) => event.preventDefault());
		}
		button.addEventListener("click", async () => {
			if (long) {
				long = false;
				return;
			}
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
	document.getElementById("code")?.addEventListener("keydown", (event) => {
		if (event.key === "Enter") document.querySelector('button[data-do="use-code"]').click();
	});
	name?.addEventListener("keydown", (event) => {
		if (event.key === "Enter") document.querySelector('button[data-do="create"]').click();
	});
});
