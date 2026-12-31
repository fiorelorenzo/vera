/**
 * The account service: signs a person in with omp's code, keeps what comes back sealed, and lets a runner reach
 * the models with a token of ours that names what it may use and can be taken back. Provider credentials never
 * leave this process.
 */
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { getEnvApiKeyName, listProvidersWithEnvKey } from "@oh-my-pi/pi-ai/env-api-key";
import type { AuthGatewayClientScope } from "@oh-my-pi/pi-ai/auth-gateway/clients";
import { type AuthGatewayRouter, createAuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway/server";
import type { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { setLogForwarder } from "@oh-my-pi/pi-utils/logger";
import { keyOnly } from "./catalog";
import type { Question, Said } from "./signin";
import { Vault } from "./vault";

/** What the app shows and waits for while a person signs in. */
export type SignInState = {
	status: "working" | "connected" | "cancelled" | "expired" | "failed";
	/** A page to open, with what the provider says about it (a code to type, among others). */
	show?: { url: string; instructions?: string };
	ask?: Question;
	/** The address the provider sends the browser to, or the code on its page, can be given. */
	paste: boolean;
	/** What was pasted did not belong to this sign-in. */
	rejected: boolean;
	progress?: string;
	error?: string;
};

export class SignIn {
	state: SignInState = { status: "working", paste: false, rejected: false };
	#change = Promise.withResolvers<void>();
	#process: Bun.Subprocess<"pipe", "pipe", "ignore">;
	#pasted = false;
	/** Ends when the sign-in does, however it does. */
	readonly ended: Promise<SignInState>;

	constructor(
		provider: string,
		options: { standIn?: string; timeoutMs: number; save: (done: Extract<Said, { done: unknown }>["done"]) => Promise<void> },
	) {
		const home = mkdtempSync(`${tmpdir()}/signin-`);
		this.#process = Bun.spawn([process.execPath, `${import.meta.dir}/signin.ts`, provider], {
			cwd: home,
			// Nothing of the service's environment: its keys and settings are not this person's.
			env: {
				PATH: process.env.PATH!,
				HOME: home,
				// Never take over a session of an app installed on the server.
				PI_AUTH_NO_BORROW: "1",
				...(options.standIn && { STANDIN: options.standIn, PI_AGY_PATH: `${import.meta.dir}/standin-agy.ts` }),
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
		});
		const expiry = setTimeout(() => this.#end({ status: "expired" }), options.timeoutMs);
		this.ended = (async () => {
			let rest = "";
			for await (const chunk of this.#process.stdout.pipeThrough(new TextDecoderStream())) {
				const lines = (rest + chunk).split("\n");
				rest = lines.pop()!;
				for (const line of lines) {
					// omp's own code may print; only our lines are JSON objects.
					if (!line.startsWith("{") || this.state.status !== "working") continue;
					const said = JSON.parse(line) as Said;
					if ("show" in said) this.#set({ show: said.show });
					else if ("ask" in said) this.#set({ ask: said.ask });
					// Asked again after a paste: omp did not take it.
					else if ("paste" in said) this.#set({ paste: true, rejected: this.#pasted });
					else if ("progress" in said) this.#set({ progress: said.progress });
					else if ("failed" in said) this.#end({ status: "failed", error: said.failed });
					else {
						try {
							await options.save(said.done);
							this.#end({ status: "connected" });
						} catch (error) {
							this.#end({ status: "failed", error: String(error) });
						}
					}
				}
			}
			clearTimeout(expiry);
			await this.#process.exited;
			this.#end({ status: "failed", error: "The sign-in stopped" });
			rmSync(home, { recursive: true, force: true });
			return this.state;
		})();
	}

	#set(patch: Partial<SignInState>): void {
		this.state = { ...this.state, ...patch };
		this.#change.resolve();
		this.#change = Promise.withResolvers();
	}

	/** The first end wins; the process goes with it. */
	#end(end: Pick<SignInState, "status" | "error">): void {
		if (this.state.status !== "working") return;
		this.#set({ ...end, ask: undefined, paste: false });
		this.#process.kill();
	}

	/** Resolves at the next change of `state`. */
	changed(): Promise<void> {
		return this.state.status === "working" ? this.#change.promise : Promise.resolve();
	}

	async until(done: (state: SignInState) => unknown): Promise<SignInState> {
		while (this.state.status === "working" && !done(this.state)) await this.changed();
		return this.state;
	}

	#send(message: object): void {
		if (this.state.status !== "working") return;
		this.#process.stdin.write(`${JSON.stringify(message)}\n`);
		void this.#process.stdin.flush();
	}

	answer(value: string): void {
		this.#set({ ask: undefined });
		this.#send({ answer: value });
	}

	paste(value: string): void {
		this.#pasted = true;
		this.#set({ paste: false, rejected: false });
		this.#send({ paste: value });
	}

	cancel(): void {
		this.#end({ status: "cancelled" });
	}
}

export type Account = {
	id: number;
	provider: string;
	kind: "sign-in" | "key";
	who?: string;
	/** When the access ends if it cannot be renewed. */
	renewBy?: number;
	/** Why the person has to sign in again. */
	lost?: string;
};

type Grant = {
	id: string;
	person: string;
	providers: ReadonlySet<string>;
	expiresAt: number;
	/** Requests in flight, cut when the token is taken back. */
	live: Set<AbortController>;
};

/** Every secret of a person that could be in an answer: tokens, keys, and the parts of a key that holds several. */
function secrets(storage: AuthStorage): string[] {
	return storage.credentials.providers().flatMap(provider =>
		storage.credentials.list(provider).flatMap(({ credential }) => {
			const held = credential.type === "api_key" ? [credential.key] : [credential.access, credential.refresh];
			return held.flatMap(value => {
				if (!value.startsWith("{")) return value.length >= 8 ? [value] : [];
				const parts = Object.values(JSON.parse(value) as Record<string, unknown>);
				return parts.filter((part): part is string => typeof part === "string" && part.length >= 16);
			});
		}),
	);
}

function hide(text: string, ...lists: string[][]): string {
	for (const list of lists) for (const secret of list) text = text.replaceAll(secret, "[hidden]");
	return text;
}

const hash = (token: string) => new Bun.CryptoHasher("sha256").update(token).digest("hex");

/** A model of omp's bundled catalogue, by `provider/id`. */
export function bundledModel(id: string, options?: { accepts?: (model: Model<Api>) => boolean }): Model<Api> | undefined {
	const slash = id.indexOf("/");
	const models = getBundledModels(id.slice(0, slash) as never) as Model<Api>[] | undefined;
	const model = models?.find(m => m.id === id.slice(slash + 1));
	return model && (options?.accepts?.(model) ?? true) ? model : undefined;
}

/** What a runner may call: the model list and the model, in the forms omp and the SDKs speak. */
const RUNNER_ROUTES: Record<string, true> = {
	"GET /v1/models": true,
	"GET /v1/pi/models": true,
	"POST /v1/pi/stream": true,
	"POST /v1/chat/completions": true,
	"POST /v1/messages": true,
	"POST /v1/responses": true,
};

const refused = (status: number, message: string) =>
	Response.json({ type: "error", error: { type: "authentication_error", message } }, { status });

export class Accounts {
	#vault: Vault;
	#grants = new Map<string, Grant>();
	#routers = new Map<string, Promise<{ storage: AuthStorage; router: AuthGatewayRouter }>>();
	/** Providers switched off by us, without a release. */
	off = new Set<string>();

	/** `upstream` replaces the way to the providers' models; `standIn` the providers of the sign-ins. Both for checks. */
	constructor(private options: { dir: string; master: Buffer; standIn?: string; upstream?: typeof fetch }) {
		// A key in the service's own environment would serve every person who has none.
		for (const provider of listProvidersWithEnvKey()) {
			const name = getEnvApiKeyName(provider);
			if (name) delete process.env[name];
		}
		this.#vault = new Vault(options.dir, options.master);
		// omp logs a provider's refusal word for word, and a refusal can quote the token. Its records come here
		// instead of its own file, with every long token-like run taken out.
		setLogForwarder({
			emit: ({ level, message, context, timestamp }) => {
				if (level === "debug") return;
				const line = JSON.stringify({ timestamp, level, message, ...context });
				appendFileSync(`${options.dir}.log`, `${line.replace(/[\w.~+/=-]{32,}/g, "…")}\n`);
			},
			flush: () => {},
		});
	}

	signIn(person: string, provider: string, { timeoutMs = 10 * 60_000 } = {}): SignIn {
		if (this.off.has(provider)) throw new Error(`${provider} is switched off`);
		return new SignIn(provider, {
			standIn: this.options.standIn,
			timeoutMs,
			save: async done => {
				const storage = await this.#vault.of(person);
				await storage.credentials.upsert(done.provider, done.credential);
			},
		});
	}

	/** For the providers omp takes a key for and has no sign-in of. */
	async connectKey(person: string, provider: string, key: string): Promise<void> {
		if (this.off.has(provider)) throw new Error(`${provider} is switched off`);
		if (!keyOnly(provider)) throw new Error(`${provider} is not connected by a key alone`);
		const storage = await this.#vault.of(person);
		await storage.credentials.upsert(provider, { type: "api_key", key, source: "login" });
	}

	/** The person's accounts, never their secrets. */
	async list(person: string): Promise<Account[]> {
		const storage = await this.#vault.of(person);
		const active = storage.credentials.providers().flatMap(provider =>
			storage.credentials.list(provider).map(({ id, credential }): Account => {
				if (credential.type === "api_key") return { id, provider, kind: "key" };
				const renewBy = credential.refreshExpires ?? (credential.refresh ? undefined : credential.expires);
				return { id, provider, kind: "sign-in", who: credential.email ?? credential.accountId, renewBy };
			}),
		);
		const lost = (await storage.credentials.listDisabled()).map((row): Account => {
			return { id: row.id, provider: row.provider, kind: "sign-in", who: row.email, lost: row.cause };
		});
		// A new sign-in after a lost one is the renewal: the old line has nothing left to say.
		return [...active, ...lost.filter(old => !active.some(a => a.provider === old.provider && a.who === old.who))];
	}

	/** Removes every account of one provider, and cuts what is running on it. */
	async disconnect(person: string, provider: string): Promise<void> {
		const storage = await this.#vault.of(person);
		await storage.credentials.remove(provider);
		for (const grant of this.#grants.values()) {
			if (grant.person === person && grant.providers.has(provider)) for (const request of grant.live) request.abort();
		}
	}

	/** Renews this person's sign-ins at one provider now, near their end or not. */
	async renew(person: string, provider: string): Promise<number> {
		const storage = await this.#vault.of(person);
		const signIns = storage.credentials.list(provider).filter(row => row.credential.type === "oauth");
		for (const { id } of signIns) await storage.oauth.refresh(id);
		return signIns.length;
	}

	/** One short question to a model of the provider, the way a runner asks it. Uses the person's plan or key. */
	async ask(person: string, provider: string): Promise<{ model: string; answer?: string; error?: string }> {
		const cheapest = ((getBundledModels(provider as never) ?? []) as Model<Api>[])
			.filter(model => model.cost.output > 0)
			.sort((a, b) => a.cost.output - b.cost.output)
			.slice(0, 3);
		if (!cheapest.length) return { model: "", error: "omp lists no model for this provider" };
		const grant = this.grant(person, [provider], 2 * 60_000);
		let last: { model: string; error: string } = { model: "", error: "" };
		try {
			// A plan does not hold every model: the next cheapest may answer where one does not.
			for (const { id } of cheapest) {
				const response = await this.handle(
					new Request("http://runner/v1/chat/completions", {
						method: "POST",
						headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" },
						body: JSON.stringify({ model: `${provider}/${id}`, messages: [{ role: "user", content: "Answer with one word: ok" }] }),
					}),
				);
				const body = (await response.json()) as { choices?: { message: { content: string } }[]; error?: { message: string } };
				const answer = body.choices?.[0]?.message.content;
				if (response.ok && answer) return { model: id, answer };
				last = { model: id, error: `${response.status} ${body.error?.message ?? "no answer"}` };
			}
			return last;
		} finally {
			this.revoke(grant.id);
		}
	}

	/** A token for one runner: these providers of this person, until then. Only its hash is kept. */
	grant(person: string, providers: string[], ttlMs: number): { id: string; token: string; expiresAt: number } {
		const token = `vera_run_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
		const grant: Grant = {
			id: crypto.randomUUID(),
			person,
			providers: new Set(providers),
			expiresAt: Date.now() + ttlMs,
			live: new Set(),
		};
		this.#grants.set(hash(token), grant);
		return { id: grant.id, token, expiresAt: grant.expiresAt };
	}

	revoke(id: string): void {
		for (const [key, grant] of this.#grants) {
			if (grant.id !== id) continue;
			this.#grants.delete(key);
			for (const request of grant.live) request.abort();
		}
	}

	/** omp's own gateway routes, one router per person over that person's storage and no other. */
	#route(person: string): Promise<{ storage: AuthStorage; router: AuthGatewayRouter }> {
		let route = this.#routers.get(person);
		if (!route) {
			route = this.#vault.of(person).then(storage => {
				// Only a stored account of this person ever pays: not a key from the environment or a file.
				const pick = storage.keys.getWithCredential.bind(storage.keys);
				storage.keys.getWithCredential = async (...args) => {
					const key = await pick(...args);
					return key?.credentialId === undefined ? undefined : key;
				};
				const router = createAuthGatewayRouter({
					storage,
					resolveModel: bundledModel,
					fetch: this.options.upstream,
					listModels: () => storage.credentials.providers().flatMap(p => (getBundledModels(p as never) ?? []) as Model<Api>[]),
				});
				return { storage, router };
			});
			this.#routers.set(person, route);
		}
		return route;
	}

	/** One request of a runner. */
	async handle(request: Request): Promise<Response> {
		const bearer = (request.headers.get("authorization")?.replace(/^Bearer /i, "") ?? request.headers.get("x-api-key")) || "";
		const grant = this.#grants.get(hash(bearer));
		if (!grant || grant.expiresAt <= Date.now()) return refused(401, "This token is not valid");
		if (!RUNNER_ROUTES[`${request.method} ${new URL(request.url).pathname}`]) return refused(404, "No such route");
		const cut = new AbortController();
		grant.live.add(cut);
		const signal = AbortSignal.any([request.signal, cut.signal, AbortSignal.timeout(grant.expiresAt - Date.now())]);
		const done = () => grant.live.delete(cut);
		const { storage, router } = await this.#route(grant.person);
		// A scoped client, in omp's words: it also drops the headers and billing options the caller sends.
		const scope: AuthGatewayClientScope = {
			name: grant.id,
			limitsModels: true,
			allows: model =>
				grant.providers.has(model.provider) && !this.off.has(model.provider) && storage.credentials.has(model.provider),
			allowsProvider: () => false,
			credentialSessionId: (_provider, session) => session,
			retain: () => () => {},
		};
		const response = await router.route(new Request(request, { signal }), "runner", scope);
		if (signal.aborted || !response.body) {
			done();
			return signal.aborted ? refused(401, "This token is not valid") : response;
		}
		// A provider may quote the account's token in an error, and omp passes its words on. Taken out line by
		// line, since an answer arrives in lines and a token has no line break.
		const before = secrets(storage);
		const scrubbed = new TransformStream<string, string>({
			transform(chunk, controller) {
				rest += chunk;
				const end = rest.lastIndexOf("\n") + 1;
				if (!end) return;
				controller.enqueue(hide(rest.slice(0, end), before, secrets(storage)));
				rest = rest.slice(end);
			},
			flush: controller => {
				if (rest) controller.enqueue(hide(rest, before, secrets(storage)));
			},
		});
		let rest = "";
		const through = new TransformStream<Uint8Array, Uint8Array>();
		const out = through.readable
			.pipeThrough(new TextDecoderStream())
			.pipeThrough(scrubbed)
			.pipeThrough(new TextEncoderStream());
		// Cut, the answer just ends, without the event that closes a whole one.
		response.body
			.pipeTo(through.writable, { signal, preventAbort: true })
			.catch(() => through.writable.close())
			.finally(done);
		return new Response(out, response);
	}

	/** The service as runners see it, on this machine only. */
	listen(port = 0): Bun.Server<undefined> {
		return Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 255, fetch: request => this.handle(request) });
	}

	async close(): Promise<void> {
		for (const route of this.#routers.values()) (await route).router.close();
	}
}
