/** Every guarantee of the trial, tried against the stand-ins. Nothing leaves the machine and nothing costs. */
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { copyFileSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { AuthStorage, resolveCredentialIdentityKey, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { hashAuthGatewayToken } from "@oh-my-pi/pi-ai/auth-gateway/clients";
import { CredentialCipher } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry/registry";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { table } from "./catalog";
import { catchReturn } from "./catch";
import { servePage } from "./page";
import { walk } from "./person";
import { Accounts, bundledModel, type SignIn } from "./service";
import { reroute, StandIn } from "./standin";

const results: { name: string; ok: boolean; note: string }[] = [];

export async function main(what: "checks" | "table"): Promise<void> {
	const home = process.env.SPIKE_HOME!;
	const standIn = new StandIn();
	const upstream = reroute(standIn.url);
	const master = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
	const options = { dir: `${home}/vault`, master, standIn: standIn.url, upstream };

	const listed = await table(new Accounts({ ...options, dir: `${home}/probe` }), standIn);
	if (what === "table") {
		await Bun.write(`${import.meta.dir}/providers.md`, listed.markdown);
		process.stdout.write(`${listed.markdown.match(/^\|`/gm)!.length} providers written\n`);
		process.exit(0);
	}

	let accounts = new Accounts(options);
	const gateway = accounts.listen();
	const url = `http://127.0.0.1:${gateway.port}`;
	/** A sign-in the person finishes, ending connected. */
	const connect = async (person: string, account: string, provider: string, answers?: string[]) => {
		const seen = await walk(accounts.signIn(person, provider), standIn, account, answers);
		assert.equal(seen.state.status, "connected", `${provider}: ${seen.state.error}`);
		return seen;
	};
	const owner = async (person: string, provider: string) => (await accounts.list(person)).find(a => a.provider === provider);
	const claude = getBundledModels("anthropic").find(m => m.id.includes("haiku"))!.id;
	const deepseek = getBundledModels("deepseek")[0]!.id;
	/** One model call of a runner, in the wire form of the provider. */
	const ask = (token: string, provider: "anthropic" | "deepseek", at = url) => {
		const model = `${provider}/${provider === "anthropic" ? claude : deepseek}`;
		return fetch(`${at}/v1/${provider === "anthropic" ? "messages" : "chat/completions"}`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ model, max_tokens: 50, stream: true, messages: [{ role: "user", content: "hi" }] }),
		});
	};

	await check("the list of providers is what omp gives now, one row each", async () => {
		assert.equal(listed.markdown, readFileSync(`${import.meta.dir}/providers.md`, "utf8"), "run `bun main.ts table`");
		return `${listed.markdown.match(/^\|`/gm)!.length} providers, ${listed.markdown.match(/\|no: /g)!.length} not connectable, each with its reason`;
	});

	await check("every sign-in of omp reaches its end against a stand-in, or says why not", async () => {
		const failed = listed.probes.filter(p => p.runs.some(r => r.state.status !== "connected")).map(p => p.policy.id);
		for (const id of failed) assert.match(listed.markdown, new RegExp(`\\|\`${id}\`\\|.*\\|no: `));
		return `${listed.probes.length} sign-ins, ${failed.length} stopped by omp with a reason: ${failed.join(", ")}`;
	});

	await check("desktop: the app catches the return to localhost while the service is elsewhere", async () => {
		const signIn = accounts.signIn("sara", "anthropic");
		const { show } = await signIn.until(s => s.show && s.paste);
		const app = catchReturn(show!.url, address => signIn.paste(address));
		assert.ok(app, "the port of the return is taken on this machine");
		// The person's browser: signs in, is sent to localhost, and finds the app there.
		const back = await standIn.browse(show!.url, "sara");
		assert.match(back, /^http:\/\/localhost:54545\/callback\?/);
		assert.equal((await fetch(back)).status, 200);
		assert.equal((await signIn.ended).status, "connected");
		app.stop();
		assert.equal((await owner("sara", "anthropic"))?.who, "sara@example.com");
		return "anthropic, port 54545";
	});

	await check("phone: the address the browser could not open is pasted", async () => {
		await connect("sara", "sara", "openai-codex");
		assert.equal((await owner("sara", "openai-codex"))?.who, "sara@example.com");
		return "openai-codex; catching it on an Android phone is phone/run.sh";
	});

	const kinds: [string, string, string[]?][] = [
		["device code", "github-copilot"],
		["approval on the provider's page", "cursor"],
		["code by email", "perplexity"],
		["code copied from the page, through a program omp runs", "antigravity-cli"],
		["return to another program's link, pasted", "gitlab-duo-agent"],
		["API key", "deepseek"],
		["API key with questions", "cloudflare-workers-ai"],
		["a choice of ways, device code", "kiro", ["2"]],
	];
	for (const [kind, provider, answers] of kinds) {
		await check(`${kind} (${provider}), the same from desktop and phone`, async () => {
			const seen = await connect("sara", "sara", provider, answers);
			assert.ok(await owner("sara", provider));
			return `shown ${seen.shown.length}, asked ${seen.asked.length}, pasted ${seen.pasted}`;
		});
	}

	await check("API key omp has no sign-in for is taken by the service", async () => {
		await accounts.connectKey("sara", "openai", "key-sara");
		assert.equal((await owner("sara", "openai"))?.kind, "key");
		await assert.rejects(accounts.connectKey("sara", "amazon-bedrock", "key-sara"));
		return "openai";
	});

	await check("cancel stops the sign-in and its process, also where omp would go on polling", async () => {
		const notes: string[] = [];
		for (const provider of ["kimi-code", "cursor"]) {
			const signIn = accounts.signIn("paolo", provider);
			await signIn.until(s => s.show);
			const started = performance.now();
			signIn.cancel();
			assert.equal((await signIn.ended).status, "cancelled");
			notes.push(`${provider} gone in ${Math.round(performance.now() - started)} ms`);
		}
		assert.deepEqual(await accounts.list("paolo"), []);
		return notes.join(", ");
	});

	await check("what expires says so: the provider's code, and our own limit", async () => {
		standIn.settings.deviceSeconds = 2;
		const code = await accounts.signIn("paolo", "kimi-code").ended;
		standIn.settings.deviceSeconds = 600;
		assert.equal(code.status, "failed");
		assert.match(code.error!, /expired|timed out/i);
		assert.equal((await accounts.signIn("paolo", "anthropic", { timeoutMs: 1500 }).ended).status, "expired");
		return `"${code.error}"`;
	});

	await check("two people at once: each gets their own, one's address is refused in the other's sign-in", async () => {
		for (const provider of ["anthropic", "openai-codex"]) {
			const sara = accounts.signIn("sara2", provider);
			const luca = accounts.signIn("luca", provider);
			const show = async (s: SignIn) => (await s.until(x => x.show && x.paste)).show!.url;
			const [forSara, forLuca] = await Promise.all([show(sara), show(luca)]);
			const saras = await standIn.browse(forSara, "sara");
			luca.paste(saras);
			assert.equal((await luca.until(s => s.rejected)).status, "working");
			luca.paste(await standIn.browse(forLuca, "luca"));
			sara.paste(saras);
			assert.deepEqual([(await sara.ended).status, (await luca.ended).status], ["connected", "connected"]);
			assert.equal((await owner("sara2", provider))?.who, "sara@example.com");
			assert.equal((await owner("luca", provider))?.who, "luca@example.com");
		}
		return "anthropic and openai-codex, four sign-ins";
	});

	await check("omp's own listener cannot do it: the third person on one server is refused", async () => {
		const stop = new AbortController();
		const login = getProviderDefinition("openai-codex")!.login!;
		const start = () => {
			const shown = Promise.withResolvers<string>();
			const done = login({ signal: stop.signal, onAuth: info => shown.resolve(info.url), fetch: globalThis.fetch });
			done.catch(error => shown.resolve(String(error.message)));
			return shown.promise;
		};
		const said = [await start(), await start(), await start()];
		stop.abort();
		assert.match(said[1]!, /localhost%3A1457/);
		assert.match(said[2]!, /in use/);
		return "openai-codex has two ports, 1455 and 1457";
	});

	await check("a copy of the folder shows no token, key, email or provider", async () => {
		const files = readdirSync(`${home}/vault`);
		const bytes = files.map(name => {
			const saved = JSON.parse(readFileSync(`${home}/vault/${name}`, "utf8"));
			return Buffer.from(saved.data, "base64").toString("latin1") + name;
		});
		// Long enough that sealed bytes cannot hold one by chance. `eyJhbGci` starts every token of the stand-in.
		for (const secret of ["example.com", "key-sara", "rt.sara.", "rt.luca.", "anthropic", "deepseek", "eyJhbGci", "SQLite format"])
			assert.ok(!bytes.some(b => b.includes(secret)), secret);
		return `${files.length} sealed files`;
	});

	await check("one person's file does not open as another's, nor with another master key", async () => {
		await assert.rejects(new Accounts({ ...options, master: Buffer.alloc(32, 7) }).list("sara"));
		const dir = `${home}/swapped`;
		const other = new Accounts({ ...options, dir });
		mkdirSync(dir, { recursive: true });
		const { Vault } = await import("./vault");
		const vault = new Vault(dir, master);
		copyFileSync(new Vault(options.dir, master).file("luca"), vault.file("sara"));
		await assert.rejects(other.list("sara"));
		return "AES-256-GCM, a key for each person, the person's name bound in";
	});

	await check("a restart keeps the accounts", async () => {
		const before = await accounts.list("sara");
		accounts = new Accounts(options);
		assert.deepEqual(await accounts.list("sara"), before);
		return `${before.length} accounts of one person`;
	});

	await check("omp's own sealing would leave the email readable", async () => {
		const db = new Database(":memory:");
		const store = new SqliteAuthCredentialStore(db, { cipher: new CredentialCipher(master), encrypt: true });
		const storage = new AuthStorage(store);
		await storage.credentials.upsert("anthropic", { type: "oauth", access: "secret-access", refresh: "r", expires: 1, email: "sara@example.com" });
		const bytes = db.serialize().toString("latin1");
		assert.ok(!bytes.includes("secret-access"));
		assert.ok(bytes.includes("sara@example.com"));
		return "the token is sealed, the column beside it is not";
	});

	const url2 = () => `http://127.0.0.1:${server.port}`;
	let server = accounts.listen();
	const hour = 3_600_000;

	await check("a runner reaches the model with our token, and the provider sees the person's", async () => {
		const { token } = accounts.grant("sara", ["anthropic", "deepseek"], hour);
		for (const provider of ["anthropic", "deepseek"] as const) {
			const answer = await (await ask(token, provider, url2())).text();
			assert.match(answer, /hello from sara/);
			assert.equal(standIn.calls.at(-1)!.account, "sara");
			assert.ok(!answer.includes(standIn.calls.at(-1)!.bearer));
		}
		return "a Claude plan on /v1/messages, an API key on /v1/chat/completions";
	});

	await check("a ChatGPT sign-in answers through the service", async () => {
		assert.equal((await accounts.ask("sara", "openai-codex")).answer, "hello from sara");
		assert.match(standIn.calls.at(-1)!.path, /codex\/responses$/);
		return "in ChatGPT's own wire form, asked in the ordinary one";
	});

	await check("the token is limited: its providers, the model routes, its time", async () => {
		const { token } = accounts.grant("sara", ["anthropic"], hour);
		const headers = { authorization: `Bearer ${token}` };
		const listedModels = (await (await fetch(`${url2()}/v1/models`, { headers })).json()) as { data: { id: string }[] };
		assert.ok(listedModels.data.length && listedModels.data.every(m => m.id.startsWith("anthropic/")));
		assert.equal((await ask(token, "deepseek", url2())).status, 404);
		for (const path of ["/v1/usage", "/v1/credentials/check", "/v1/tunnel", "/v1/embeddings"])
			assert.equal((await fetch(`${url2()}${path}`, { headers })).status, 404, path);
		assert.equal((await ask("vera_run_nobody", "anthropic", url2())).status, 401);
		const short = accounts.grant("sara", ["anthropic"], 50);
		await Bun.sleep(80);
		assert.equal((await ask(short.token, "anthropic", url2())).status, 401);
		return "another provider, other routes, a stranger and an expired token refused";
	});

	await check("one person's runner never gets another's account, 60 calls together", async () => {
		const sara = accounts.grant("sara2", ["anthropic"], hour).token;
		const luca = accounts.grant("luca", ["anthropic"], hour).token;
		const before = standIn.calls.length;
		const answers = await Promise.all(
			Array.from({ length: 60 }, async (_, i) => (await ask(i % 2 ? luca : sara, "anthropic", url2())).text()),
		);
		answers.forEach((answer, i) => assert.match(answer, new RegExp(`hello from ${i % 2 ? "luca" : "sara"}`)));
		assert.equal(standIn.calls.length - before, 60);
		// Luca never connected DeepSeek; Sara did.
		assert.notEqual((await ask(accounts.grant("luca", ["deepseek"], hour).token, "deepseek", url2())).status, 200);
		return "30 each, no crossing";
	});

	await check("a key lying in the service's environment serves nobody", async () => {
		const before = standIn.calls.length;
		process.env.DEEPSEEK_API_KEY = Bun.env.DEEPSEEK_API_KEY = "key-server";
		const answer = await ask(accounts.grant("luca", ["deepseek"], hour).token, "deepseek", url2());
		delete process.env.DEEPSEEK_API_KEY;
		delete Bun.env.DEEPSEEK_API_KEY;
		assert.notEqual(answer.status, 200);
		assert.equal(standIn.calls.length, before);
		return `refused with ${answer.status}`;
	});

	/** Reads an answer to its end or to the cut, and says when that was. */
	const drain = async (response: Response) => {
		let text = "";
		try {
			for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) text += chunk;
		} catch {}
		return { text, at: performance.now() };
	};

	await check("a token taken back stops a running answer and every call after", async () => {
		const grant = accounts.grant("sara", ["anthropic"], hour);
		standIn.settings.slowMs = 8000;
		const before = standIn.abandoned;
		const running = drain(await ask(grant.token, "anthropic", url2()));
		await Bun.sleep(500);
		const revoked = performance.now();
		accounts.revoke(grant.id);
		const { text, at } = await running;
		assert.ok(at - revoked < 1000, `${at - revoked} ms`);
		assert.ok(!text.includes("message_stop"));
		assert.equal((await ask(grant.token, "anthropic", url2())).status, 401);
		await Bun.sleep(300);
		assert.equal(standIn.abandoned - before, 1, "the provider was not told to stop");
		return `cut in ${Math.round(at - revoked)} ms, and the provider's side too`;
	});

	await check("a token that expires, an account removed: the running answer stops too", async () => {
		standIn.settings.slowMs = 8000;
		const started = performance.now();
		const short = await drain(await ask(accounts.grant("sara", ["anthropic"], 1000).token, "anthropic", url2()));
		assert.ok(short.at - started < 2000);
		const running = drain(await ask(accounts.grant("sara2", ["anthropic"], hour).token, "anthropic", url2()));
		await Bun.sleep(300);
		const removed = performance.now();
		await accounts.disconnect("sara2", "anthropic");
		assert.ok((await running).at - removed < 1000);
		standIn.settings.slowMs = 0;
		return "both under a second";
	});

	await check("a provider switched off by us serves and signs in nobody", async () => {
		accounts.off.add("anthropic");
		const { token } = accounts.grant("sara", ["anthropic"], hour);
		assert.equal((await ask(token, "anthropic", url2())).status, 404);
		assert.throws(() => accounts.signIn("sara", "anthropic"));
		accounts.off.delete("anthropic");
		return "a list in the service, no release";
	});

	await check("an error that quotes the person's token does not reach the runner with it", async () => {
		standIn.settings.quoteBearer = true;
		const answer = await ask(accounts.grant("sara", ["anthropic"], hour).token, "anthropic", url2());
		const text = await answer.text();
		standIn.settings.quoteBearer = false;
		assert.ok(!text.includes(standIn.calls.at(-1)!.bearer), text.slice(0, 200));
		return `status ${answer.status}`;
	});

	await check("a token near its end is renewed once when two runs ask together", async () => {
		standIn.settings.tokenSeconds = 30;
		await connect("giulia", "giulia", "anthropic");
		standIn.settings.tokenSeconds = 3600;
		const { token } = accounts.grant("giulia", ["anthropic"], hour);
		const before = standIn.renewals.length;
		const calls = standIn.calls.length;
		await Promise.all([ask(token, "anthropic", url2()).then(r => r.text()), ask(token, "anthropic", url2()).then(r => r.text())]);
		assert.equal(standIn.renewals.length - before, 1);
		const [first, second] = standIn.calls.slice(calls);
		assert.equal(first!.bearer, second!.bearer);
		return "one renewal, both runs on the new token";
	});

	await check("the new renewal token is on disk: after a restart it renews again", async () => {
		standIn.settings.tokenSeconds = 30;
		await connect("giulia", "giulia", "anthropic");
		const { token } = accounts.grant("giulia", ["anthropic"], hour);
		const before = standIn.renewals.length;
		assert.match(await (await ask(token, "anthropic", url2())).text(), /hello from giulia/);
		server.stop(true);
		accounts = new Accounts(options);
		server = accounts.listen();
		const again = accounts.grant("giulia", ["anthropic"], hour).token;
		assert.match(await (await ask(again, "anthropic", url2())).text(), /hello from giulia/);
		// A renewal token works once at the stand-in: the second renewal passed only with the one saved by the first.
		assert.ok(standIn.renewals.length - before >= 2);
		assert.equal((await owner("giulia", "anthropic"))?.lost, undefined);
		standIn.settings.tokenSeconds = 3600;
		return `${standIn.renewals.length - before} renewals, across a restart`;
	});

	await check("a sign-in the provider ended asks the person to sign in again", async () => {
		standIn.settings.tokenSeconds = 30;
		await connect("paolo", "paolo", "anthropic");
		standIn.settings.tokenSeconds = 3600;
		standIn.settings.refuseRefresh = true;
		const { token } = accounts.grant("paolo", ["anthropic"], hour);
		assert.notEqual((await ask(token, "anthropic", url2())).status, 200);
		const lost = await owner("paolo", "anthropic");
		assert.ok(lost?.lost, "not marked");
		standIn.settings.refuseRefresh = false;
		await connect("paolo", "paolo", "anthropic");
		assert.deepEqual((await accounts.list("paolo")).map(a => a.lost), [undefined]);
		assert.match(await (await ask(token, "anthropic", url2())).text(), /hello from paolo/);
		return "listed as lost with omp's reason, gone after the new sign-in";
	});

	await check("the service's log holds no token or key", async () => {
		// Ours, where omp's records are sent, and whatever omp might still have written by itself.
		const files = [...new Bun.Glob("**/*.log*").scanSync({ cwd: home, absolute: true, dot: true })];
		const log = files.map(file => readFileSync(file, "utf8")).join("");
		assert.match(log, /rejected …/, "the refusal that quoted a token is not in the log");
		assert.ok(!/eyJ[\w-]+\.eyJ|rt\.(sara|luca|giulia|paolo)\.|key-(sara|luca)/.test(log));
		return "the refusal that quoted a token is there with the token taken out; omp by itself writes it in full";
	});

	await thePage(accounts, standIn);
	await ompAsRunner(accounts, url2(), standIn, claude);
	await ompsOwnServers(standIn, master, ask);

	server.stop(true);
	gateway.stop(true);
	standIn.stop();
	const failed = results.filter(r => !r.ok).length;
	process.stdout.write(`\n${results.length - failed} of ${results.length} checks passed\n`);
	process.exit(failed ? 1 : 0);
}

async function check(name: string, run: () => Promise<string>): Promise<void> {
	let ok = true;
	let note: string;
	try {
		note = await Promise.race([
			run(),
			Bun.sleep(60_000).then(() => {
				throw new Error("no end after 60 s");
			}),
		]);
	} catch (error) {
		ok = false;
		note = error instanceof Error ? error.message : String(error);
	}
	results.push({ name, ok, note });
	process.stdout.write(`${ok ? "ok  " : "FAIL"} ${name}\n     ${note.replaceAll("\n", "\n     ")}\n`);
}

/** The owner's page, driven as a browser behind a proxy drives it. */
async function thePage(accounts: Accounts, standIn: StandIn): Promise<void> {
	const lines: string[] = [];
	const { server, links } = servePage(accounts, { port: 0, log: line => lines.push(line) });
	const at = `http://127.0.0.1:${server.port}`;
	const code = new URLSearchParams(links[0]).get("codice")!;
	const headers: Record<string, string> = { "x-vera": "1", "x-forwarded-proto": "https", host: "trial.example.com" };
	const call = async (action: string, body?: object) => {
		const response = await fetch(`${at}/api/${action}`, { method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body) });
		return { response, text: await response.text() };
	};

	await check("the page: a link works once, and nothing answers without it", async () => {
		assert.equal((await call("state")).response.status, 401);
		assert.equal((await call("start", { provider: "anthropic" })).response.status, 401);
		const entered = await call("enter", { code });
		assert.equal(entered.response.status, 200);
		const cookie = entered.response.headers.get("set-cookie")!;
		assert.match(cookie, /HttpOnly; SameSite=Strict.*Secure/);
		assert.equal((await call("enter", { code })).response.status, 401);
		headers.cookie = cookie.split(";")[0]!;
		assert.equal((await call("state")).response.status, 200);
		const { "x-vera": _, ...foreign } = headers;
		assert.equal((await fetch(`${at}/api/cancel`, { method: "POST", headers: foreign, body: "{}" })).status, 403);
		const html = await (await fetch(`${at}/`)).text();
		assert.ok(!/(href|src|action)="\/|fetch\("\/|https?:\/\/(127|localhost)/.test(html), "an address of the page is not relative");
		return "two links, one for the computer and one for the phone; all addresses relative";
	});

	await check("the page: Claude by the address, ChatGPT by a code, a message and a renewal, no secret shown", async () => {
		const seen: string[] = [];
		const until = async (done: (state: any) => unknown) => {
			for (let i = 0; i < 200; i++) {
				const { text } = await call("state");
				seen.push(text);
				const state = JSON.parse(text);
				if (done(state)) return state;
				await Bun.sleep(50);
			}
			throw new Error(`still ${seen.at(-1)!.slice(0, 300)}`);
		};
		await call("start", { provider: "anthropic" });
		const claude = await until(s => s.signIn.show && s.signIn.paste);
		assert.equal(claude.signIn.localhost, "http://localhost:54545");
		await call("paste", { value: await standIn.browse(claude.signIn.show.url, "giulia") });
		await until(s => s.signIn.status === "connected");
		await call("start", { provider: "openai-codex-device" });
		const chatgpt = await until(s => s.signIn.code);
		standIn.approve(chatgpt.signIn.code, "giulia");
		await until(s => s.signIn.status === "connected");
		for (const provider of ["anthropic", "openai-codex"]) {
			seen.push((await call("try", { provider })).text);
			assert.match(seen.at(-1)!, /hello from giulia/);
			seen.push((await call("renew", { provider })).text);
			assert.match(seen.at(-1)!, /Rinnovo riuscito/);
		}
		await call("remove", { provider: "anthropic" });
		await call("remove", { provider: "openai-codex" });
		for (const text of [...seen, ...lines]) assert.ok(!/eyJ[\w-]+\.eyJ|rt\.giulia\.|key-giulia/.test(text), text.slice(0, 300));
		return `${lines.length} lines of log, none with a secret`;
	});
	server.stop(true);
}

/** The real omp, as a runner would run it: a home of its own, our address and our token in place of an account. */
async function ompAsRunner(accounts: Accounts, url: string, standIn: StandIn, model: string): Promise<void> {
	const omp = process.env.OMP_BIN ?? Bun.which("omp");
	if (!omp) {
		process.stdout.write("skip the real omp as a runner: set OMP_BIN\n");
		return;
	}
	await check("the real omp answers through the service, holds no credential, and stops with the token", async () => {
		const home = `${process.env.SPIKE_HOME}/runner`;
		const grant = accounts.grant("sara", ["anthropic"], 3_600_000);
		mkdirSync(`${home}/.omp/agent`, { recursive: true });
		writeFileSync(
			`${home}/.omp/agent/models.yml`,
			`providers:\n  anthropic:\n    baseUrl: ${url}\n    apiKey: ${grant.token}\n    transport: pi-native\n`,
		);
		const run = async () => {
			const child = Bun.spawn([omp, "-p", "--no-session", "--no-tools", "--model", `anthropic/${model}`, "Say hello"], {
				cwd: home,
				env: { PATH: process.env.PATH!, HOME: home },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				timeout: 40_000,
			});
			const out = await new Response(child.stdout).text();
			const err = await new Response(child.stderr).text();
			return { out, err, code: await child.exited };
		};
		const version = (await Bun.$`${omp} --version`.env({ PATH: process.env.PATH!, HOME: home }).text()).trim();
		const first = await run();
		assert.match(first.out, /hello from sara/, first.err.slice(-400));
		const provider = standIn.calls.at(-1)!.bearer;
		for (const file of new Bun.Glob("**/*").scanSync({ cwd: home, dot: true, absolute: true }))
			assert.ok(!(await Bun.file(file).text()).includes(provider), `the provider's token is in ${file}`);
		accounts.revoke(grant.id);
		const calls = standIn.calls.length;
		const second = await run();
		assert.equal(standIn.calls.length, calls);
		assert.ok(!second.out.includes("hello from"));
		return `${version}, transport pi-native; after revoke it exits ${second.code}`;
	});
}

/** `omp auth-gateway` and `omp auth-broker`, run from omp's library, to see what they would give us. */
async function ompsOwnServers(
	standIn: StandIn,
	master: Buffer,
	ask: (token: string, provider: "anthropic" | "deepseek", at: string) => Promise<Response>,
): Promise<void> {
	// One store holding two people, as a single broker or gateway would.
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	await storage.credentials.reload();
	const sara = { type: "oauth" as const, access: "standin-access-of-sara", refresh: "rt.sara.1", expires: Date.now() + 3_600_000, email: "sara@example.com" };
	await storage.credentials.upsert("anthropic", sara);
	await storage.credentials.upsert("deepseek", { type: "api_key", key: "key-luca", source: "login" });
	const identity = resolveCredentialIdentityKey("anthropic", sara)!;
	const client = (token: string, accounts?: Record<string, string[]>) => ({
		name: token,
		tokenSha256: hashAuthGatewayToken(token),
		accounts,
	});
	const gateway = startAuthGateway({
		storage,
		bind: "127.0.0.1:0",
		bearerTokens: [],
		resolveModel: bundledModel,
		fetch: globalThis.fetch,
		clients: [client("unbound"), client("sara", { anthropic: [identity] }), client("luca", { deepseek: ["any"] })],
	});

	await check("omp auth-gateway: a client can be tied to sign-ins, not to API keys", async () => {
		assert.match(await (await ask("sara", "anthropic", gateway.url)).text(), /hello from/);
		assert.notEqual((await ask("sara", "deepseek", gateway.url)).status, 200);
		assert.notEqual((await ask("luca", "deepseek", gateway.url)).status, 200);
		assert.match(await (await ask("unbound", "deepseek", gateway.url)).text(), /hello from luca/);
		return "Luca cannot be tied to his own key; a client with no list uses anybody's";
	});

	await check("omp auth-gateway: taking a client away leaves its running answer running", async () => {
		standIn.settings.slowMs = 2000;
		const response = await ask("sara", "anthropic", gateway.url);
		gateway.setClients([]);
		const text = await response.text();
		standIn.settings.slowMs = 0;
		assert.match(text, /message_stop/);
		assert.equal((await ask("sara", "anthropic", gateway.url)).status, 401);
		return "the next call is refused, the running one goes to its end; tokens have no expiry";
	});
	await gateway.close();

	await check("omp auth-broker: whoever holds its token reads everybody's keys", async () => {
		const broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: ["b"], disableRefresher: true });
		const snapshot = await (await fetch(`${broker.url}/v1/snapshot`, { headers: { authorization: "Bearer b" } })).text();
		await broker.close();
		assert.ok(snapshot.includes("standin-access-of-sara") && snapshot.includes("key-luca"));
		assert.ok(!snapshot.includes("rt.sara.1"));
		return "access tokens and API keys in clear, renewal tokens withheld: a runner must never have it";
	});
}
