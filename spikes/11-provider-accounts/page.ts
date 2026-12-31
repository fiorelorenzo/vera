/**
 * The page on which the owner signs in to real providers. It is the app of the trial: it shows what each sign-in
 * asks, hands back what the person types, and never receives a credential. It listens on 127.0.0.1 and is meant
 * to be reached through a proxy under another name, so every address in it is relative.
 *
 * Who may use it: a code in the address, good for one browser. Once traded it is spent, and the browser holds a
 * cookie instead. Two are made, one for the computer and one for the phone.
 */
import { authPolicyFor, authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import { keyOnly } from "./catalog";
import { wayBack } from "./catch";
import { short } from "./redact";
import { Accounts, type SignIn } from "./service";

const PERSON = "owner";
const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
const nameOf = (provider: string) => {
	const policy = authPolicyFor(provider);
	return provider === "anthropic" ? "Claude" : provider.startsWith("openai-codex") ? "ChatGPT" : (policy?.name ?? provider);
};

export function servePage(accounts: Accounts, { port, log }: { port: number; log: (line: string) => void }) {
	const codes = new Set([random(), random()]);
	const links = [...codes].map(code => `?codice=${code}`);
	const sessions = new Set<string>();
	const tried: Record<string, string> = {};
	let current: { provider: string; signIn: SignIn } | undefined;
	const providers = authProviders()
		.filter(p => !p.disabled && (p.login || keyOnly(p.id)))
		.map(p => ({ id: p.id, name: p.name, key: !p.login }));

	const state = async () => {
		const signIn = current?.signIn.state;
		const back = signIn?.show && wayBack(signIn.show.url);
		return {
			accounts: (await accounts.list(PERSON)).map(account => ({ ...account, name: nameOf(account.provider), tried: tried[account.provider] })),
			signIn: current && {
				provider: current.provider,
				name: nameOf(current.provider),
				...signIn,
				code: signIn?.show?.instructions?.match(/(?:enter|confirm) code:?\s+([\w-]{4,})/i)?.[1],
				localhost: back?.hostname === "localhost" || back?.hostname === "127.0.0.1" ? back.origin : undefined,
			},
			providers,
		};
	};

	const actions: Record<string, (body: Record<string, string>) => Promise<void> | void> = {
		start: ({ provider }) => {
			current?.signIn.cancel();
			const signIn = accounts.signIn(PERSON, provider!);
			current = { provider: provider!, signIn };
			log(`${provider}: sign-in started`);
			void signIn.ended.then(end => log(`${provider}: sign-in ${end.status}${end.error ? `: ${end.error}` : ""}`));
		},
		key: async ({ provider, key }) => {
			await accounts.connectKey(PERSON, provider!, key!);
			log(`${provider}: key saved`);
		},
		answer: ({ value }) => current?.signIn.answer(value ?? ""),
		paste: ({ value }) => {
			const back = current?.signIn.state.show && wayBack(current.signIn.state.show.url);
			// Which of the two forms a real provider gave back: worth knowing, and no secret.
			log(`${current?.provider}: pasted ${/^\w+:\/\//.test(value ?? "") ? "an address" : "a code"} (expected return ${back?.origin ?? "none"})`);
			current?.signIn.paste(value ?? "");
		},
		cancel: () => current?.signIn.cancel(),
		try: async ({ provider }) => {
			const { model, answer, error } = await accounts.ask(PERSON, provider!);
			tried[provider!] = answer ? `Messaggio di prova riuscito: ${model} ha risposto «${answer.slice(0, 80)}».` : `Messaggio di prova non riuscito (${model}): ${short(error)}`;
			log(`${provider}: test message ${answer ? `answered by ${model}` : `failed (${model}): ${short(error)}`}`);
		},
		renew: async ({ provider }) => {
			try {
				const count = await accounts.renew(PERSON, provider!);
				tried[provider!] = count ? "Rinnovo riuscito." : "Questo accesso non ha un rinnovo.";
				log(`${provider}: ${count ? "renewed" : "nothing to renew"}`);
			} catch (error) {
				tried[provider!] = `Rinnovo non riuscito: ${short(error)}`;
				log(`${provider}: renewal failed: ${short(error)}`);
			}
		},
		remove: async ({ provider }) => {
			await accounts.disconnect(PERSON, provider!);
			delete tried[provider!];
			log(`${provider}: removed`);
		},
	};

	const headers = {
		"cache-control": "no-store",
		"referrer-policy": "no-referrer",
		"x-frame-options": "DENY",
		"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'",
	};
	const json = (value: unknown, status = 200, extra?: Record<string, string>) => Response.json(value, { status, headers: { ...headers, ...extra } });

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port,
		idleTimeout: 120,
		// Bun's default answers a broken request with a page that quotes the source.
		development: false,
		maxRequestBodySize: 65_536,
		error: () => new Response("", { status: 500 }),
		fetch: async request => {
			const { pathname } = new URL(request.url);
			const at = pathname.indexOf("/api/");
			if (at < 0) return new Response(HTML, { headers: { ...headers, "content-type": "text/html; charset=utf-8" } });
			const action = pathname.slice(at + 5);
			// A header of our own: a page of another site cannot send it without asking first, and is not answered.
			if (request.method === "POST" && request.headers.get("x-vera") !== "1") return json({}, 403);
			const body = request.method === "POST" ? ((await request.json()) as Record<string, string>) : {};
			if (request.method === "POST" && action === "enter") {
				if (!codes.delete(body.code!)) return json({}, 401);
				const session = random();
				sessions.add(session);
				log("a browser entered");
				const secure = request.headers.get("x-forwarded-proto") === "https" ? "; Secure" : "";
				return json({}, 200, { "set-cookie": `vera_prova=${session}; HttpOnly; SameSite=Strict; Max-Age=86400${secure}` });
			}
			const session = request.headers.get("cookie")?.match(/(?:^|; )vera_prova=([\w-]+)/)?.[1];
			if (!session || !sessions.has(session)) return json({}, 401);
			if (request.method === "GET" && action === "state") return json(await state());
			const run = request.method === "POST" && Object.hasOwn(actions, action) ? actions[action] : undefined;
			if (!run) return json({}, 404);
			try {
				await run(body);
			} catch (error) {
				return json({ error: short(error) }, 400);
			}
			return json(await state());
		},
	});
	return { server, links };
}

export async function main(): Promise<void> {
	// The accounts live in the throwaway home, under a key that exists only while the page runs.
	const accounts = new Accounts({ dir: `${process.env.SPIKE_HOME}/vault`, master: Buffer.from(crypto.getRandomValues(new Uint8Array(32))) });
	const log = (line: string) => process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${line}\n`);
	const { server, links } = servePage(accounts, { port: Number(process.env.PORT ?? 8911), log });
	process.stdout.write(
		`The page is on http://127.0.0.1:${server.port}/ . Each link works once; behind a proxy keep the part from "?".\n` +
			`  computer: http://127.0.0.1:${server.port}/${links[0]}\n` +
			`  phone:    http://127.0.0.1:${server.port}/${links[1]}\n` +
			"Stop it with Ctrl-C: the accounts are deleted with it.\n",
	);
	await new Promise(() => {});
}

const HTML = `<!doctype html>
<html lang="it">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Prova degli accessi</title>
<style>
	:root { color-scheme: light dark; }
	body { font: 16px/1.5 system-ui, sans-serif; max-width: 36rem; margin: 0 auto; padding: 1rem; }
	h1 { font-size: 1.4rem; } h2 { font-size: 1.1rem; margin-top: 2rem; }
	button, input, select, .open { font: inherit; padding: .6rem .9rem; border-radius: .5rem; border: 1px solid #8886; }
	button, .open { cursor: pointer; background: #8882; color: inherit; text-decoration: none; display: inline-block; }
	.main { display: block; width: 100%; margin: .5rem 0; font-size: 1.1rem; background: #2563eb; color: white; border: 0; padding: .9rem; }
	input, select { box-sizing: border-box; width: 100%; margin: .5rem 0; background: transparent; color: inherit; }
	section { border: 1px solid #8886; border-radius: .7rem; padding: 0 1rem 1rem; margin: 1rem 0; }
	li { margin: .6rem 0; }
	.code { font: 700 1.6rem ui-monospace, monospace; letter-spacing: .1em; margin-right: .5rem; }
	.row { display: flex; flex-wrap: wrap; gap: .5rem; margin: .5rem 0; }
	.quiet { opacity: .7; font-size: .9rem; }
</style>
<h1>Prova degli accessi</h1>
<div id="app" aria-live="polite"></div>
<script>
const app = document.getElementById("app");
const code = new URLSearchParams(location.search).get("codice");
const openOthers = { open: false };
let drawn = "";

function h(tag, props = {}, ...children) {
	const node = Object.assign(document.createElement(tag), props);
	node.append(...children.filter(c => c !== undefined && c !== null && c !== false));
	return node;
}
const button = (label, press, className = "") => h("button", { type: "button", className, onclick: press }, label);

async function call(action, body) {
	const answer = await fetch("api/" + action, body ? { method: "POST", headers: { "x-vera": "1", "content-type": "application/json" }, body: JSON.stringify(body) } : {});
	if (answer.status === 401) return gate();
	const value = await answer.json();
	if (value.error && !value.accounts) return alert("Operazione non riuscita: " + value.error);
	draw(value);
}

function gate() {
	drawn = "";
	app.replaceChildren(
		h("p", {}, code ? "Premi per usare questa pagina da questo browser." : "Questa pagina si apre solo con il link completo, una volta per browser."),
		code ? button("Entra", async () => {
			const answer = await fetch("api/enter", { method: "POST", headers: { "x-vera": "1" }, body: JSON.stringify({ code }) });
			if (!answer.ok) return app.replaceChildren(h("p", {}, "Questo link è già stato usato. Serve un link nuovo."));
			history.replaceState(null, "", location.pathname);
			call("state");
		}, "main") : undefined,
	);
}

function field(label, send, secret) {
	const input = h("input", { type: secret ? "password" : "text", autocomplete: "off", spellcheck: false, ariaLabel: label, placeholder: label });
	return h("form", { onsubmit: event => { event.preventDefault(); send(input.value.trim()); } }, input, h("button", {}, "Conferma"));
}

function open(signIn) {
	return h("a", { className: "open", href: signIn.show.url, target: "_blank", rel: "noreferrer noopener" }, "Apri la pagina di " + signIn.name);
}

function steps(signIn) {
	const parts = [h("h2", {}, "Accesso a " + signIn.name)];
	const { show, ask, localhost } = signIn;
	if (signIn.status === "connected") parts.push(h("p", {}, "Accesso riuscito."));
	else if (signIn.status === "failed") parts.push(h("p", {}, "Accesso non riuscito: " + signIn.error), h("p", {}, "Premi di nuovo il pulsante dell'accesso."));
	else if (signIn.status === "expired") parts.push(h("p", {}, "Il tempo è scaduto. Premi di nuovo il pulsante dell'accesso."));
	else if (signIn.status === "cancelled") parts.push(h("p", {}, "Accesso annullato."));
	else {
		if (ask) {
			parts.push(h("p", {}, signIn.name + " chiede:"), h("p", { className: "quiet" }, ask.message),
				field(ask.placeholder || "Risposta", value => call("answer", { value }), /key|token|cookie/i.test(ask.message)));
		} else if (show && localhost) {
			parts.push(h("ol", {},
				h("li", {}, open(signIn), h("br"), "Accedi e conferma la richiesta."),
				h("li", {}, "Il browser va a un indirizzo che inizia con " + localhost + " e la pagina non si apre. È previsto."),
				h("li", {}, "Copia l'indirizzo completo dalla barra in alto."),
				h("li", {}, "Torna qui, incolla l'indirizzo e premi Conferma.")),
				h("p", { className: "quiet" }, "Se invece vedi un codice, copia il codice e incollalo qui."));
		} else if (show && signIn.code) {
			const copy = button("Copia il codice", () => navigator.clipboard.writeText(signIn.code).then(() => copy.textContent = "Codice copiato"));
			parts.push(h("ol", {},
				h("li", {}, h("span", { className: "code" }, signIn.code), copy),
				h("li", {}, open(signIn), h("br"), "Accedi, incolla il codice e conferma."),
				h("li", {}, "Torna qui: la pagina si aggiorna da sola.")));
			if (signIn.provider === "openai-codex-device")
				parts.push(h("p", { className: "quiet" }, "Se OpenAI rifiuta il codice, attiva l'accesso con codice del dispositivo nelle impostazioni di sicurezza di ChatGPT, oppure usa l'accesso dal sito."));
		} else if (show) {
			parts.push(h("p", {}, open(signIn)), h("p", { className: "quiet" }, show.instructions || "Accedi e conferma, poi torna qui."));
		} else parts.push(h("p", {}, "Attendi."));
		if (signIn.rejected) parts.push(h("p", {}, "Questo indirizzo non è di questo accesso. Copia l'indirizzo dell'ultima pagina aperta."));
		if (signIn.paste && !ask) parts.push(field("Incolla qui l'indirizzo o il codice", value => call("paste", { value })));
		parts.push(h("p", { className: "quiet" }, "Hai 10 minuti."), button("Annulla", () => call("cancel", {})));
	}
	return h("section", {}, ...parts);
}

function account(a) {
	const who = a.who || (a.kind === "key" ? "chiave salvata" : "");
	const act = action => event => { event.target.disabled = true; event.target.textContent = "Attendi"; drawn = ""; call(action, { provider: a.provider }); };
	return h("section", {},
		h("h2", {}, a.name + (who ? " · " + who : "")),
		a.lost ? h("p", {}, "L'accesso è scaduto. Premi di nuovo il pulsante dell'accesso per rinnovarlo.") : h("p", {}, "Collegato."),
		!a.lost && a.renewBy ? h("p", { className: "quiet" }, "Da rinnovare entro il " + new Date(a.renewBy).toLocaleDateString("it-IT") + ".") : undefined,
		a.tried ? h("p", {}, a.tried) : undefined,
		h("div", { className: "row" },
			!a.lost ? button("Invia un messaggio di prova", act("try")) : undefined,
			!a.lost && a.kind === "sign-in" ? button("Rinnova l'accesso", act("renew")) : undefined,
			button("Scollega", act("remove"))),
		!a.lost ? h("p", { className: "quiet" }, "Il messaggio di prova è di poche parole e usa il tuo piano o la tua chiave.") : undefined);
}

function others(state) {
	const start = provider => () => call("start", { provider });
	const kinds = [
		["Codice da inserire (GitHub Copilot)", "github-copilot"],
		["Ritorno al computer (OpenRouter)", "openrouter"],
		["Conferma sul sito (Cursor)", "cursor"],
		["Codice per email (Perplexity)", "perplexity"],
		["Codice da copiare (Antigravity)", "antigravity-cli"],
		["Ritorno a un altro programma (GitLab Duo Agent)", "gitlab-duo-agent"],
		["Chiave API (DeepSeek)", "deepseek"],
	];
	const select = h("select", { ariaLabel: "Fornitore" }, ...state.providers.map(p => h("option", { value: p.id }, p.name + (p.key ? " (chiave)" : ""))));
	const key = h("input", { type: "password", autocomplete: "off", ariaLabel: "Chiave API", placeholder: "Chiave API, solo per i fornitori segnati (chiave)" });
	const details = h("details", { open: openOthers.open, ontoggle: () => openOthers.open = details.open },
		h("summary", {}, "Altri tipi di accesso"),
		h("div", { className: "row" }, ...kinds.map(([label, id]) => button(label, start(id)))),
		h("p", {}, "Un altro fornitore:"), select, key,
		button("Accedi", () => state.providers.find(p => p.id === select.value).key ? call("key", { provider: select.value, key: key.value.trim() }) : call("start", { provider: select.value })));
	return details;
}

function draw(state) {
	if (!state) return;
	const { progress, ...signIn } = state.signIn || {};
	// Redrawn only on a change, so what the person is typing stays.
	const next = JSON.stringify([signIn, state.accounts]);
	if (next === drawn) return;
	drawn = next;
	app.replaceChildren(
		h("p", {}, "Collega i tuoi account per provare l'accesso. Le credenziali restano cifrate sul server di prova e vengono cancellate quando la prova si chiude."),
		button("Accedi con Claude", () => call("start", { provider: "anthropic" }), "main"),
		button("Accedi con ChatGPT", () => call("start", { provider: "openai-codex-device" }), "main"),
		button("Accedi a ChatGPT dal sito, senza codice", () => call("start", { provider: "openai-codex" })),
		state.signIn ? steps(state.signIn) : "",
		...state.accounts.map(account),
		h("h2", {}, ""), others(state));
}

call("state");
setInterval(() => { if (drawn) call("state"); }, 1500);
</script>
</html>
`;
