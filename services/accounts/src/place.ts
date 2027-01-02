/**
 * Inside the process of one account: what is done with its credential. The renewal of one, what a
 * plan has left, the models it has, and the model calls. It keeps nothing on disk: every credential comes with its
 * request and leaves with its answer.
 */
import { timingSafeEqual } from "node:crypto";
import type { AuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import times from "../times.json";
import { modelsOf, renew, storageOf, usageOf } from "./account";
import { model } from "./model";
import { hide, InUse, logClean, secretsOf, short } from "./secrets";

const no = (status: number, error: string) => Response.json({ error }, { status });

/** Listens on this machine, for the service only, and says where on its output. `upstream` is for tests. */
export function servePlace(upstream?: typeof fetch): void {
	const inUse = new InUse();
	logClean(inUse);
	const expected = new Bun.CryptoHasher("sha256").update(process.env.VERA_PLACE_SECRET!).digest();

	async function handle(request: Request): Promise<Response> {
		const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
		if (!timingSafeEqual(new Bun.CryptoHasher("sha256").update(bearer).digest(), expected)) return no(511, "not_vera");
		const url = new URL(request.url);
		const first = url.pathname.split("/")[1];
		if (first === "model") return modelCall(request, url);
		const { provider, credential } = (await request.json()) as { provider: string; credential: AuthCredential };
		const account = request.headers.get("x-vera-account")!;
		let release = () => {};
		let secrets: string[] = [];
		try {
			secrets = secretsOf(credential);
			release = inUse.add(secrets);
			if (first === "renew") {
				// Not the caller's signal: a renewal the provider may have heard of runs to its end.
				const renewed = await renew(provider, credential, AbortSignal.timeout(times.providerMs));
				return Response.json(renewed, { status: "ended" in renewed ? 410 : 200 });
			}
			const storage = await storageOf(provider, credential, upstream, {});
			try {
				if (first === "usage") return Response.json(await usageOf(provider, storage));
				if (first === "models") {
					const models = await modelsOf(account, provider, credential, storage, upstream);
					// The chat models, with what the server orders them by.
					return Response.json(
						models
							.filter((model) => !model.kind || model.kind === "chat")
							.map(({ id, name, reasoning, input, contextWindow, maxTokens, cost, identity }) => ({
								// As a job names it.
								id: `${provider}/${id}`,
								name,
								reasoning,
								images: input.includes("image"),
								context_window: contextWindow,
								max_tokens: maxTokens,
								// A million tokens of an answer at list price, where omp knows it.
								price: cost.output > 0 ? cost.output : null,
								class: identity.class,
								revision: identity.revision?.split(".").map(Number) ?? [],
							})),
					);
				}
			} finally {
				storage.close();
			}
			return no(404, "unknown");
		} catch (error) {
			process.stderr.write(`${first} of ${provider} failed: ${hide(short(error), secrets)}\n`);
			return no(502, "provider_failed");
		} finally {
			release();
		}
	}

	/** `body` is the credential, as long as `x-vera-credential-bytes` says, and then the runner's own body. */
	async function modelCall(request: Request, url: URL): Promise<Response> {
		const length = Number(request.headers.get("x-vera-credential-bytes"));
		const provider = request.headers.get("x-vera-provider")!;
		const account = request.headers.get("x-vera-account")!;
		const method = request.headers.get("x-vera-method")!;
		const called = request.headers.get("x-vera-name") ?? provider;
		const bytes = new Uint8Array(await request.arrayBuffer());
		const credential = JSON.parse(new TextDecoder().decode(bytes.subarray(0, length))) as AuthCredential;
		const headers = new Headers(request.headers);
		for (const name of [...headers.keys()]) {
			if (name === "authorization" || name === "content-length" || name === "host" || name.startsWith("x-vera-"))
				headers.delete(name);
		}
		const runners = new Request(`http://runner${url.pathname.slice("/model".length)}${url.search}`, {
			method,
			headers,
			...(method === "POST" && { body: bytes.subarray(length) }),
			signal: request.signal,
		});
		return model({ provider, name: called, account, credential, request: runners }, upstream, inUse);
	}

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 255,
		// An error says nothing of this machine.
		development: false,
		error: (error) => {
			process.stderr.write(`a request failed: ${hide(short(error), inUse)}\n`);
			return no(500, "failed");
		},
		fetch: handle,
	});
	process.stdout.write(`{"port":${server.port}}\n`);
	// The service is gone.
	process.stdin.on("end", () => process.exit(0)).resume();
}
