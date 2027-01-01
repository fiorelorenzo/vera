// Connects a real model account to a server running on this machine, from the terminal, until the app has its page:
//
//   VERA_TOKEN=<of `vera-server dev-session`> node scripts/try-accounts.mjs [way]
//
// Without a way it lists them (`anthropic` is Claude, `openai-codex` ChatGPT). It signs in, says what the plan has left
// and asks one short question through the token a runner would get: that one uses your plan.
import { createInterface } from "node:readline/promises";

const server = process.env.VERA_SERVER ?? "http://127.0.0.1:8740";
const token = process.env.VERA_TOKEN;
if (!token) throw new Error("set VERA_TOKEN to what `vera-server dev-session` printed");
const terminal = createInterface({ input: process.stdin, output: process.stdout });

async function api(method, path, body, bearer = token) {
	const response = await fetch(`${server}${path}`, {
		method,
		headers: { authorization: `Bearer ${bearer}`, ...(body && { "content-type": "application/json" }) },
		body: body && JSON.stringify(body),
	});
	const text = await response.text();
	const said = text ? JSON.parse(text) : null;
	if (!response.ok && said?.error !== "risk") throw new Error(`${method} ${path}: ${response.status} ${text}`);
	return said;
}

/** The person's own space, as the connection of a device says it. */
function ownSpace() {
	const socket = new WebSocket(`${server.replace(/^http/, "ws")}/live`, {
		headers: { authorization: `Bearer ${token}` },
	});
	return new Promise((resolve, reject) => {
		socket.onopen = () => socket.send(JSON.stringify({ do: "hello", protocol: 1 }));
		socket.onerror = () => reject(new Error("the server does not take the connection"));
		socket.onmessage = ({ data }) => {
			const { is, spaces } = JSON.parse(data);
			if (is !== "welcome") return;
			resolve(spaces.find((space) => space.kind === "personal").id);
			socket.close();
		};
	});
}

async function signIn(way) {
	let view = await api("POST", "/api/models/sign-ins", { way });
	if (view.error === "risk") {
		if ((await terminal.question(`${view.warning}\nAccept the risk? (yes/no) `)) !== "yes") return;
		view = await api("POST", "/api/models/sign-ins", { way, accept_risk: true });
	}
	let shown = "";
	let done = -1;
	while (view.status === "working") {
		const { show, ask, paste, rejected, version } = view;
		if (show && show.url !== shown) {
			shown = show.url;
			console.log(`\nOpen:\n  ${show.url}\n${show.instructions ?? ""}${show.code ? `\nCode: ${show.code}` : ""}`);
		}
		if ((ask || (paste && shown)) && version > done) {
			if (rejected) console.log("That did not belong to this sign-in.");
			const words = ask
				? ask.message
				: "Paste the address your browser ended on (it may not load), or the code of the page";
			const typed = await terminal.question(`${words}: `);
			done = version;
			await api("POST", `/api/models/sign-ins/${view.id}`, ask ? { answer: typed } : { paste: typed });
		}
		view = await api("GET", `/api/models/sign-ins/${view.id}?seen=${view.version}`);
	}
	console.log(`\nSign-in ${view.status}${view.error ? `: ${view.error}` : ""}`);
	return view.account;
}

const way = process.argv[2];
if (!way) {
	for (const provider of await api("GET", "/api/models/providers")) {
		for (const { id } of provider.ways) console.log(`${id.padEnd(28)} ${provider.name}`);
	}
} else {
	const id = await signIn(way);
	if (id) {
		const account = (await api("GET", "/api/models/accounts")).find((a) => a.id === id);
		console.log(account);
		console.log("Left of the plan:", (await api("GET", `/api/models/accounts/${id}/usage`)).limits);
		const models = await api("GET", `/api/models/accounts/${id}/models`);
		const model = models.find((m) => /haiku|mini|flash/.test(m.id)) ?? models[0];
		const given = await api("POST", "/api/models/token", { space: await ownSpace() });
		const messages = [{ role: "user", content: "Answer with one word: ok" }];
		const path = `/model/${account.provider}/v1/chat/completions`;
		const answer = await api("POST", path, { model: model.id, messages }, given.token);
		console.log(`${model.id} answered: ${answer.choices[0].message.content}`);
		await api("DELETE", `/api/models/tokens/${given.id}`);
	}
}
terminal.close();
