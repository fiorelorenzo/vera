/** The service as the server reaches it, against stand-ins: nothing leaves the machine and nothing costs. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Provider } from "../src/providers";
import type { SignInState } from "../src/signins";
import { reply } from "./person";

const root = `${import.meta.dir}/../../..`;
let child: Bun.Subprocess<"pipe", "pipe", "inherit">;
let world: { service: string; standIn: string; secret: string; home: string };

beforeAll(async () => {
	child = Bun.spawn([process.execPath, `${import.meta.dir}/world.ts`], {
		env: { PATH: process.env.PATH! },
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
	world = JSON.parse(line.split("\n")[0]!);
});

afterAll(async () => {
	child.stdin.end();
	await child.exited;
});

const service = (path: string, init: RequestInit = {}) =>
	fetch(`${world.service}${path}`, { ...init, headers: { authorization: `Bearer ${world.secret}`, ...init.headers } });
const post = (path: string, body: unknown) => service(path, { method: "POST", body: JSON.stringify(body) });

type Control = {
	back?: string;
	calls: { bearer: string; account: string }[];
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

test("every provider of omp is connected by a sign-in that reaches its end, or says why not", async () => {
	const listed = (await (await service("/providers")).json()) as Provider[];
	const { facts } = await standIn();
	// What we say about omp's providers is still about providers omp has.
	for (const id of facts.ours) expect(facts.omp).toContain(id);
	const ways = listed.flatMap((provider) => provider.ways.map((way) => way.id));
	for (const provider of listed) expect(provider.ways.length > 0).toBe(!provider.unavailable);
	const failed: string[] = [];
	let next = 0;
	await Promise.all(
		Array.from({ length: 6 }, async () => {
			while (next < ways.length) {
				const way = ways[next++]!;
				// Kiro asks first which of its ways to sign in.
				const state = await connect(way, "sara", way === "kiro" ? ["2"] : []);
				if (state.status !== "connected") failed.push(`${way}: ${state.error}`);
			}
		}),
	);
	expect(failed).toEqual([]);
	expect(ways.length).toBeGreaterThan(90);
}, 240_000);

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
			"x-vera-provider": "anthropic",
			"x-vera-account": crypto.randomUUID(),
			"x-vera-credential-bytes": `${sealed.length}`,
		},
		body: new Blob([sealed, JSON.stringify(body)]),
	});
};

test("a provider that quotes the token back does not hand it to the caller", async () => {
	const done = (await connect("anthropic", "sara")).done!;
	const [model] = (await (
		await post("/models", { account: "a", provider: "anthropic", credential: done.credential })
	).json()) as { id: string }[];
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
