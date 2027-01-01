/**
 * The account service: what only omp's library knows, for `vera-server` and nobody else. The flows of sign-in, the
 * renewal of a credential, what a plan has left, and the model calls in each provider's language. It keeps nothing on
 * disk: every credential comes with its request and leaves with its answer.
 */
import { timingSafeEqual } from "node:crypto";
import type { AuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { getEnvApiKeyName, listProvidersWithEnvKey } from "@oh-my-pi/pi-ai/env-api-key";
import { modelsOf, renew, storageOf, usageOf } from "./account";
import { model } from "./model";
import { findWay, providers } from "./providers";
import { InUse, logClean, secretsOf, short } from "./secrets";
import { SignIn, type Spawn } from "./signins";

export type Options = {
	/** Only whoever sends it is served. */
	secret: string;
	port: number;
	/** In tests only: stand-ins instead of the providers, and the sign-in processes sent to them. */
	upstream?: typeof fetch;
	signIn?: Spawn;
	/** In tests only: omp 19.9.1 warns of no sign-in a server can run, and the yes to a warning is still to be tried. */
	warnings?: Record<string, string>;
};

/** Sign-ins at once: each is a process. */
const MOST_SIGN_INS = 16;
/** How long the end of a sign-in waits to be read. */
const KEPT_MS = 60_000;

const no = (status: number, error: string) => Response.json({ error }, { status });

export function serve(options: Options): Bun.Server<undefined> {
	// A key in the service's own environment would serve every person who has none.
	for (const provider of listProvidersWithEnvKey()) {
		const name = getEnvApiKeyName(provider);
		if (name) delete process.env[name];
	}
	const inUse = new InUse();
	logClean(inUse);
	const signIns = new Map<string, SignIn>();
	const expected = new Bun.CryptoHasher("sha256").update(options.secret).digest();

	const allowed = (request: Request) => {
		const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
		return timingSafeEqual(new Bun.CryptoHasher("sha256").update(bearer).digest(), expected);
	};

	async function handle(request: Request): Promise<Response> {
		// A status no provider answers with, so that it is not taken for a refusal of the sign-in.
		if (!allowed(request)) return no(511, "not_vera");
		const url = new URL(request.url);
		const [, first, second] = url.pathname.split("/");
		if (first === "model") return modelCall(request, url);
		if (first === "providers" && request.method === "GET") {
			const listed = providers();
			for (const way of listed.flatMap((p) => p.ways)) way.warning = options.warnings?.[way.id] ?? way.warning;
			return Response.json(listed);
		}
		if (first === "sign-ins") return signInRoute(request, second);
		if (request.method !== "POST") return no(404, "unknown");
		const { provider, credential, account } = (await request.json()) as {
			provider: string;
			credential: AuthCredential;
			account: string;
		};
		const secrets = secretsOf(credential);
		const release = inUse.add(secrets);
		try {
			if (first === "renew") {
				const renewed = await renew(provider, credential, AbortSignal.timeout(30_000));
				return Response.json(renewed, { status: "ended" in renewed ? 410 : 200 });
			}
			const storage = await storageOf(provider, credential, options.upstream, {});
			try {
				if (first === "usage") return Response.json(await usageOf(provider, storage));
				if (first === "models") {
					const models = await modelsOf(account, provider, storage, options.upstream);
					return Response.json(
						models.map(({ id, name, reasoning, input, contextWindow, maxTokens }) => ({
							// As a job names it.
							id: `${provider}/${id}`,
							name,
							reasoning,
							images: input.includes("image"),
							context_window: contextWindow,
							max_tokens: maxTokens,
						})),
					);
				}
			} finally {
				storage.close();
			}
			return no(404, "unknown");
		} catch (error) {
			process.stderr.write(`${first} of ${provider} failed: ${short(error)}\n`);
			return no(502, "provider_failed");
		} finally {
			release();
		}
	}

	async function signInRoute(request: Request, id: string | undefined): Promise<Response> {
		if (!id) {
			const { way } = (await request.json()) as { way: string };
			if (!findWay(way)) return no(404, "unknown");
			if ([...signIns.values()].filter((s) => s.state.status === "working").length >= MOST_SIGN_INS)
				return no(503, "busy");
			const started = crypto.randomUUID();
			const signIn = new SignIn(way, options.signIn ?? {});
			signIns.set(started, signIn);
			void signIn.ended.then(() => setTimeout(() => signIns.delete(started), KEPT_MS).unref());
			return Response.json({ id: started });
		}
		const signIn = signIns.get(id);
		if (!signIn) return no(404, "unknown");
		if (request.method === "DELETE") {
			signIn.cancel();
			signIns.delete(id);
			return new Response(null, { status: 204 });
		}
		if (request.method === "POST") {
			const said = (await request.json()) as { answer?: string; paste?: string };
			if (said.answer !== undefined) signIn.answer(said.answer);
			else if (said.paste !== undefined) signIn.paste(said.paste);
			return new Response(null, { status: 204 });
		}
		const { state } = signIn;
		// The credential is handed over once.
		if (state.done) signIns.delete(id);
		return Response.json(state);
	}

	/** `body` is the credential, as long as `x-vera-credential-bytes` says, and then the runner's own body. */
	async function modelCall(request: Request, url: URL): Promise<Response> {
		const length = Number(request.headers.get("x-vera-credential-bytes"));
		const provider = request.headers.get("x-vera-provider")!;
		const account = request.headers.get("x-vera-account")!;
		const method = request.headers.get("x-vera-method")!;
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
		return model({ provider, account, credential, request: runners }, options.upstream, inUse);
	}

	return Bun.serve({ hostname: "127.0.0.1", port: options.port, idleTimeout: 255, fetch: handle });
}
