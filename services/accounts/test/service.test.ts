/** The service as the server reaches it, against stand-ins: nothing leaves the machine and nothing costs. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import { CHOSEN, type Provider } from "../src/providers";
import type { SignInState } from "../src/signins";
import { reply } from "./person";

const root = `${import.meta.dir}/../../..`;
let world: { service: string; standIn: string; secret: string; home: string };

/** The service and its stand-ins, in a process of their own. */
async function startWorld(env: Record<string, string> = {}) {
	const child = Bun.spawn([process.execPath, `${import.meta.dir}/world.ts`], {
		env: { PATH: process.env.PATH!, ...env },
		stdin: "pipe",
		stdout: "pipe",
	});
	const reader = child.stdout.getReader();
	let line = "";
	while (!line.includes("\n")) {
		const { value, done } = await reader.read();
		if (done) throw new Error("the service did not start");
		line += new TextDecoder().decode(value);
	}
	reader.releaseLock();
	const said = JSON.parse(line.split("\n")[0]!) as typeof world;
	const end = async () => {
		child.stdin.end();
		await child.exited;
	};
	return { ...said, end };
}

let end: () => Promise<void>;
beforeAll(async () => {
	({ end, ...world } = await startWorld());
});
afterAll(() => end());

const service = (path: string, init: RequestInit = {}) =>
	fetch(`${world.service}${path}`, { ...init, headers: { authorization: `Bearer ${world.secret}`, ...init.headers } });
/** What the server asks of one account: whose it is and which it is go with it. */
const post = (path: string, body: unknown, account = "sara-account") =>
	service(path, {
		method: "POST",
		headers: { "x-vera-person": "sara", "x-vera-account": account },
		body: JSON.stringify(body),
	});

type Control = {
	back?: string;
	calls: { host: string; path: string; bearer: string; account: string; body: string; probe: string }[];
	issued: string[];
	facts: { omp: string[]; ours: string[] };
};
const standIn = async (said: object = {}) =>
	(await (await fetch(`${world.standIn}/__control`, { method: "POST", body: JSON.stringify(said) })).json()) as Control;

/** Goes through a sign-in to its end, as a person does. `answers` are typed first. */
async function connect(way: string, account: string, answers: string[] = []) {
	const { id } = (await (await post("/sign-ins", { way })).json()) as { id: string };
	let shown = "";
	let back: string | undefined;
	let pasted = false;
	const typed = [...answers];
	const end = Date.now() + 60_000;
	while (Date.now() < end) {
		const state = (await (await service(`/sign-ins/${id}`)).json()) as SignInState;
		if (state.status !== "working") return state;
		const { show, ask, paste } = state;
		if (show && show.url !== shown) {
			shown = show.url;
			const params = new URL(show.url).searchParams;
			if (params.has("redirect_uri") || params.has("callback_url"))
				back = (await standIn({ browse: { url: show.url, account } })).back;
			else await standIn({ approve: { shown: `${show.url} ${show.instructions}`, account } });
		} else if (ask) await post(`/sign-ins/${id}`, { answer: typed.shift() ?? reply(ask, account) });
		else if (paste && shown && !pasted) {
			pasted = true;
			await post(`/sign-ins/${id}`, { paste: back ?? `code-${account}` });
		} else await Bun.sleep(30);
	}
	throw new Error(`${way} did not end`);
}

test("omp's library is the version of the omp the product runs", () => {
	const version = /pub const VERSION: &str = "([^"]+)"/.exec(
		readFileSync(`${root}/crates/omp/src/lib.rs`, "utf8"),
	)![1]!;
	const { dependencies } = JSON.parse(readFileSync(`${import.meta.dir}/../package.json`, "utf8"));
	for (const name of ["pi-ai", "pi-catalog", "pi-utils"]) {
		expect(dependencies[`@oh-my-pi/${name}`]).toBe(version);
		const installed = Bun.resolveSync(`@oh-my-pi/${name}/package.json`, import.meta.dir);
		expect(JSON.parse(readFileSync(installed, "utf8")).version).toBe(version);
	}
});

test("only whoever has the secret is served", async () => {
	for (const authorization of ["", "Bearer nobody", `Bearer ${world.secret}x`]) {
		expect((await fetch(`${world.service}/providers`, { headers: { authorization } })).status).toBe(511);
	}
	expect((await service("/providers")).status).toBe(200);
});

/** The sign-ins made so far: what one test connected, another does not connect again. */
const signed = new Map<string, SignInState>();
async function signedIn(way: string, name: string) {
	const key = `${way} ${name}`;
	const state = signed.get(key) ?? (await connect(way, name));
	signed.set(key, state);
	return state.done!;
}

test("every provider of omp is connected by a sign-in that reaches its end, or says why not", async () => {
	const listed = (await (await service("/providers")).json()) as Provider[];
	const { facts } = await standIn();
	// What we say about omp's providers is still about providers omp has.
	for (const id of facts.ours) expect(facts.omp).toContain(id);
	const ways = listed.flatMap((provider) => [...provider.ways, ...provider.others].map((way) => way.id));
	for (const provider of listed) expect(provider.ways.length > 0).toBe(!provider.unavailable);
	const failed: string[] = [];
	let next = 0;
	await Promise.all(
		Array.from({ length: 6 }, async () => {
			while (next < ways.length) {
				const way = ways[next++]!;
				const state = await connect(way, "sara");
				if (state.status !== "connected") failed.push(`${way}: ${state.error}`);
				else signed.set(`${way} sara`, state);
			}
		}),
	);
	expect(failed).toEqual([]);
	expect(ways.length).toBeGreaterThan(90);
}, 240_000);

test("every provider of omp has one way in, and another only where the first cannot work", async () => {
	const listed = (await (await service("/providers")).json()) as Provider[];
	// Several sign-ins of omp for one account are a choice of ours: a new one fails here until it is made.
	const stored = new Map<string, number>();
	for (const { id, storeAs } of authProviders()) stored.set(storeAs ?? id, (stored.get(storeAs ?? id) ?? 0) + 1);
	const several = [...stored].filter(([, count]) => count > 1).map(([provider]) => provider);
	expect(Object.keys(CHOSEN).sort()).toEqual(several.sort());
	for (const { provider, ways, unavailable } of listed) {
		if (unavailable) expect([provider, ways]).toEqual([provider, []]);
		else {
			const ids: (string | undefined)[] = ways.map((way) => way.id);
			expect([provider, ids]).toEqual([provider, [...(CHOSEN[provider] ?? [ids[0]])]]);
		}
	}
	const of = (provider: string) => listed.find((p) => p.provider === provider)!.ways.map((way) => way.id);
	const others = listed.flatMap((p) => p.others.map((way) => [p.provider, way.id]));
	expect(others.map(([provider]) => provider).sort()).toEqual(["devin", "kiro", "kiro", "kiro", "kiro"]);
	expect(of("anthropic")).toEqual(["anthropic"]);
	expect(of("openai-codex")).toEqual(["openai-codex", "openai-codex-device"]);
	expect(of("zai")).toEqual(["zai"]);
});

test("an account id that omp makes up is not given as whose the account is", async () => {
	expect((await signedIn("kiro", "sara")).who).toBeUndefined();
	expect((await signedIn("anthropic", "sara")).who).toBe("sara@example.com");
});

test("a question that is a choice we make is answered by the service, and never shown", async () => {
	for (const [way, page] of [
		["github-copilot", "https://github.com/device"],
		["kiro", "sign in with Google"],
		["kiro-github", "sign in with GitHub"],
	] as const) {
		const { id } = (await (await post("/sign-ins", { way })).json()) as { id: string };
		let state: SignInState;
		do {
			await Bun.sleep(30);
			state = (await (await service(`/sign-ins/${id}`)).json()) as SignInState;
		} while (state.status === "working" && !state.show && !state.ask);
		expect([way, state.ask, `${state.show?.url} ${state.show?.instructions}`]).toEqual([
			way,
			undefined,
			expect.stringContaining(page),
		]);
		await service(`/sign-ins/${id}`, { method: "DELETE" });
	}
});

test("an address of the person's own is refused with a sentence, and nothing is asked of it", async () => {
	const typed: [way: string, answers: string[]][] = [
		["alibaba-coding-plan", ["3", "https://proxy.example.com/v1"]],
		["alibaba-token-plan", ["3", "https://proxy.example.com/v1"]],
		["otari", ["3", "https://proxy.example.com/api/v1"]],
		["kiro-company", ["https://internal.example.com/start"]],
		["deepseek", ['{"token":"key-sara","baseUrl":"https://internal.example.com/v1"}']],
	];
	const before = (await standIn()).calls.length;
	for (const [way, answers] of typed) {
		const state = await connect(way, "sara", answers);
		expect([way, state.status, state.error]).toEqual([
			way,
			"failed",
			"A custom or Enterprise address is not supported yet.",
		]);
	}
	expect((await standIn()).calls.length).toBe(before);
});

test("a pasted code is taken only when it is bound to the sign-in that asked for it", async () => {
	// Z.AI's flow has no PKCE: only the state says which sign-in a code belongs to.
	const { id } = (await (await post("/sign-ins", { way: "zai-coding-plan" })).json()) as { id: string };
	const read = async () => (await (await service(`/sign-ins/${id}`)).json()) as SignInState;
	const until = async (wanted: (state: SignInState) => boolean) => {
		let state = await read();
		while (!wanted(state) && state.status === "working") {
			await Bun.sleep(30);
			state = await read();
		}
		return state;
	};
	const { show } = await until((state) => state.paste);
	for (const bare of ["code-luca", "zcode://zai-auth/callback?code=code-luca"]) {
		await post(`/sign-ins/${id}`, { paste: bare });
		const state = await until((state) => state.paste);
		expect([bare, state.status, state.rejected]).toEqual([bare, "working", true]);
	}
	const { back } = await standIn({ browse: { url: show!.url, account: "sara" } });
	await post(`/sign-ins/${id}`, { paste: back });
	expect((await until((state) => state.status !== "working")).status).toBe("connected");
});

test("every other provider that takes a pasted code binds it with PKCE", () => {
	const unbound = authProviders()
		.filter(({ login }) => login?.kind === "oauth-code" && !login.pkce)
		.map(({ id }) => id);
	expect(unbound).toEqual(["zai-coding-plan"]);
});

test("a credential that cannot be read is answered without a word about this machine", async () => {
	const credential = { type: "api_key", key: "{not a document" };
	const answer = await post("/usage", { provider: "deepseek", credential });
	expect([answer.status, await answer.text()]).toEqual([502, '{"error":"provider_failed"}']);
});

test("an access with no way to renew it ends when the provider refuses it", async () => {
	const done = (await connect("anthropic", "sara")).done!;
	const credential = { ...done.credential, refresh: "" };
	const answer = await post("/renew", { provider: "anthropic", credential });
	expect([answer.status, await answer.json()]).toEqual([410, { ended: "the provider refused it" }]);
});

test("a device code that nobody types runs out, and the sign-in says why", async () => {
	await standIn({ settings: { deviceSeconds: 2 } });
	const { id } = (await (await post("/sign-ins", { way: "kimi-code" })).json()) as { id: string };
	let state: SignInState;
	do {
		await Bun.sleep(100);
		state = (await (await service(`/sign-ins/${id}`)).json()) as SignInState;
	} while (state.status === "working");
	await standIn({ settings: { deviceSeconds: 600 } });
	expect(state.status).toBe("failed");
	expect(state.error).toMatch(/expired|timed out/i);
});

/** One model call, as the server passes it on. */
const ask = (credential: object, body: object) => {
	const sealed = new TextEncoder().encode(JSON.stringify(credential));
	return service("/model/v1/messages", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-vera-method": "POST",
			"x-vera-person": "sara",
			"x-vera-provider": "anthropic",
			"x-vera-account": crypto.randomUUID(),
			"x-vera-credential-bytes": `${sealed.length}`,
		},
		body: new Blob([sealed, JSON.stringify(body)]),
	});
};

test("a provider that quotes the token back does not hand it to the caller", async () => {
	const done = (await connect("anthropic", "sara")).done!;
	const [model] = (await (await post("/models", { provider: "anthropic", credential: done.credential })).json()) as {
		id: string;
	}[];
	const request = {
		model: model!.id,
		max_tokens: 10,
		stream: true,
		messages: [{ role: "user", content: "the-words-of-sara" }],
	};
	expect(await (await ask(done.credential, request)).text()).toContain("hello from sara");
	await standIn({ settings: { quoteBearer: true } });
	const answer = await (await ask(done.credential, request)).text();
	await standIn({ settings: { quoteBearer: false } });
	const { calls } = await standIn();
	expect(answer).not.toContain(calls.at(-1)!.bearer);
	expect(answer).not.toContain("raw-http-request");
});

test("a key too short to be taken for one is hidden from the words of a provider that refuses it", async () => {
	await standIn({ settings: { quoteBearer: true } });
	const state = await connect("deepseek", "sara", ["key-bad-7781"]);
	await standIn({ settings: { quoteBearer: false } });
	expect(state.status).toBe("failed");
	expect(state.error).toContain("[hidden]");
	expect(state.error).not.toContain("key-bad-7781");
});

test("nothing of a person, token or words, is written to disk", async () => {
	const { issued } = await standIn();
	expect(issued.length).toBeGreaterThan(10);
	const secrets = [...issued, "key-sara", "the-words-of-sara"];
	const files = [...new Bun.Glob("**/*").scanSync({ cwd: world.home, absolute: true, dot: true, onlyFiles: true })];
	const holding = files.filter((file) => {
		const text = readFileSync(file, "latin1");
		return secrets.some((secret) => text.includes(secret));
	});
	expect(holding).toEqual([]);
});

/** One call in the form every provider's is translated from, as the server passes it on for an account. */
const chat = (
	person: string,
	done: { provider: string; credential: object },
	model: string,
	account = `${person}-${done.provider}`,
	words = "the same words",
) => {
	const sealed = new TextEncoder().encode(JSON.stringify(done.credential));
	const body = {
		model,
		stream: true,
		prompt_cache_key: "the-same-key",
		messages: [
			{ role: "system", content: "Answer briefly." },
			{ role: "user", content: words },
		],
	};
	return service("/model/v1/chat/completions", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-vera-method": "POST",
			"x-vera-person": person,
			"x-vera-provider": done.provider,
			"x-vera-account": account,
			"x-vera-credential-bytes": `${sealed.length}`,
		},
		body: new Blob([sealed, JSON.stringify(body)]),
		signal: AbortSignal.timeout(20_000),
	});
};

test("two people with the same key and the same words share nothing, through any provider", async () => {
	const listed = (await (await service("/providers")).json()) as Provider[];
	const reached = new Set<string>();
	const crossed: string[] = [];
	const modelOf = async (done: { provider: string; credential: object }, account: string) =>
		((await (await post("/models", done, account)).json()) as { id: string }[])[0]?.id;
	const ask = async (name: string, ...call: Parameters<typeof chat>) => {
		const answer = await (await chat(...call)).text().catch(() => "");
		const other = name === "sara" ? "luca" : "sara";
		if (answer.includes(other)) crossed.push(`${call[1].provider}: ${name} was answered for ${other}`);
		if (answer.includes(`hello from ${name}`)) reached.add(call[1].provider);
	};

	// Two people, each with a process of their account: Sara, then Luca with the same key and words, then Sara again.
	// One provider for each of the forms a call is translated into, since a process is the same wall for all of them.
	await Promise.all(
		["anthropic", "deepseek", "openai", "openai-codex", "cursor"].map(async (way) => {
			const [sara, luca] = await Promise.all([signedIn(way, "sara"), signedIn(way, "luca")]);
			const model = (await modelOf(sara, `sara-${sara.provider}`))!;
			await ask("sara", "sara", sara, model);
			await ask("luca", "luca", luca, model);
			await ask("sara", "sara", sara, model);
		}),
	);
	// Two accounts of one person, a work one and a home one, share no more than two people do.
	const [work, home] = await Promise.all([signedIn("deepseek", "sara"), signedIn("deepseek", "luca")]);
	const first = (await modelOf(work, "work"))!;
	await ask("sara", "sara", work, first, "work");
	await ask("luca", "sara", home, first, "home");

	// Every provider once. The wall between accounts is proven above, so one process, kept warm, serves them all: six
	// at a time, since several wait a while for a list of models that no stand-in has.
	let next = 0;
	await Promise.all(
		Array.from({ length: 6 }, async () => {
			while (next < listed.length) {
				const way = listed[next++]!.ways[0]?.id;
				if (!way) continue;
				const done = await signedIn(way, "sara");
				const model = await modelOf(done, "every-provider");
				if (model) await ask("sara", "sara", done, model, "every-provider", "other words");
			}
		}),
	);

	const { calls } = await standIn();
	for (const call of calls) {
		const other = call.account === "sara" ? "luca" : "sara";
		if (call.probe === other) crossed.push(`${call.host}: the probe's global held ${other} for ${call.account}`);
		if (call.body.includes(`seen-by-${other}`)) crossed.push(`${call.host}: ${call.account} sent what was ${other}'s`);
	}
	expect([...new Set(crossed)].slice(0, 8)).toEqual([]);
	expect(reached).toContain("cursor");
	expect(reached.size).toBeGreaterThan(60);
}, 240_000);

test("a renewal whose caller leaves runs to its end, and keeps its place while it does", async () => {
	// One process at a time: another account's request wants the only place.
	const few = await startWorld({ VERA_TEST_PLACES: "1" });
	const control = async (said: object = {}) =>
		(await (await fetch(`${few.standIn}/__control`, { method: "POST", body: JSON.stringify(said) })).json()) as {
			renewals: string[];
			renewalsLost: number;
		};
	const ask = (path: string, account: string, body: object, signal?: AbortSignal) =>
		fetch(`${few.service}${path}`, {
			method: "POST",
			headers: { authorization: `Bearer ${few.secret}`, "x-vera-person": account, "x-vera-account": account },
			body: JSON.stringify(body),
			...(signal && { signal }),
		});
	const credential = { type: "oauth", access: "a.b.c", refresh: "rt.sara.1", expires: Date.now() + 60_000 };
	await control({ settings: { slowRefreshMs: 1_500 } });
	const gone = new AbortController();
	const left = ask("/renew", "sara", { provider: "anthropic", credential }, gone.signal).catch(() => "left");
	while (!(await control()).renewals.length) await Bun.sleep(20);
	gone.abort();
	expect(await left).toBe("left");
	await ask("/usage", "luca", { provider: "deepseek", credential: { type: "api_key", key: "key-luca" } });
	// Past the time the provider takes, so that it has answered whoever is still there.
	await Bun.sleep(2_000);
	const { renewals, renewalsLost } = await control();
	expect([renewals, renewalsLost]).toEqual([["sara"], 0]);
	await few.end();
}, 60_000);
