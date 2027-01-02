/**
 * A model call of a runner, as the server passes it on: omp's own gateway routes over one account, which translate
 * to each provider's language. The answer comes back with the account's secrets taken out.
 */
import type { AuthGatewayClientScope } from "@oh-my-pi/pi-ai/auth-gateway/clients";
import { createAuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway/server";
import type { AuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { modelsOf, storageOf, type Verdict } from "./account";
import { hide, type InUse, secretsOf, short } from "./secrets";

/** What a runner may ask: the list of the models and a model, in the forms omp and the SDKs speak. */
const ROUTES: Record<string, true> = {
	"GET /v1/models": true,
	"GET /v1/pi/models": true,
	"POST /v1/pi/stream": true,
	"POST /v1/chat/completions": true,
	"POST /v1/messages": true,
	"POST /v1/responses": true,
};

/** How long the answer is held to see whether the provider refused it, before it is passed on as it is. */
const HELD_AT_MOST = 30_000;

export type Call = {
	provider: string;
	/** What the runner calls the provider: its own name, or `provider~id` for a further account of it. */
	name: string;
	/** Names the account, for what is remembered of it in memory. */
	account: string;
	credential: AuthCredential;
	/** The runner's request, with the path the runner asked. */
	request: Request;
};

const failure = (status: number, type: string, message: string, headers?: Record<string, string>) =>
	Response.json({ type: "error", error: { type, message } }, { status, ...(headers && { headers }) });

/**
 * What each form of answer writes before the provider has said anything: the opening events of omp's own form, of
 * Anthropic's and of OpenAI's two.
 */
const OPENING =
	/"type":\s*"(start|message_start|ping|response\.created|response\.in_progress)"|"delta":\{"role":"assistant"\}/;

/** The first event of a stream that says something: comments keep it alive and the opening ones say nothing yet. */
function firstWord(text: string): string | undefined {
	// The last piece may be half a line.
	return text
		.split("\n")
		.slice(0, -1)
		.find((line) => line.startsWith("data:") && !OPENING.test(line))
		?.slice(5);
}

function wordsOf(data: string | undefined): string | undefined {
	try {
		const event = JSON.parse(data ?? "") as {
			errorMessage?: string;
			error?: { errorMessage?: string; message?: string };
		};
		return event.error?.errorMessage ?? event.error?.message ?? event.errorMessage;
	} catch {
		return;
	}
}

/**
 * A provider that is down is left at once: omp's libraries would ask it again and again here, for minutes, while the
 * job has another model to pass to. omp itself, which knows the job's chain, decides whether to ask again.
 */
function once(upstream: typeof fetch | undefined): typeof fetch {
	const asked = async (input: string | URL | Request, init?: RequestInit) => {
		const answer = await (upstream ?? fetch)(input, init);
		if (answer.status < 500) return answer;
		const headers = new Headers(answer.headers);
		headers.set("x-should-retry", "false");
		return new Response(answer.body, { status: answer.status, headers });
	};
	return Object.assign(asked, { preconnect: fetch.preconnect });
}

export async function model(call: Call, upstream: typeof fetch | undefined, inUse: InUse): Promise<Response> {
	const { provider, name, account, credential, request } = call;
	const path = new URL(request.url).pathname;
	if (!ROUTES[`${request.method} ${path}`]) return failure(404, "not_found_error", "no such route");

	const verdict: Verdict = {};
	const secrets = secretsOf(credential);
	const release = inUse.add(secrets);
	let storage: Awaited<ReturnType<typeof storageOf>> | undefined;
	let list: Awaited<ReturnType<typeof modelsOf>>;
	try {
		storage = await storageOf(provider, credential, upstream, verdict);
		// Asked of the provider once an hour, where omp asks it.
		list = await modelsOf(account, provider, credential, storage, upstream);
	} catch (error) {
		storage?.close();
		release();
		throw error;
	}
	const router = createAuthGatewayRouter({
		storage,
		fetch: once(upstream),
		resolveModel: (id, options) => {
			const found = list.find((m) => `${name}/${m.id}` === id);
			return found && (options?.accepts?.(found) ?? true) ? found : undefined;
		},
		// omp takes of a provider's list what says it is that provider's.
		listModels: () => (name === provider ? list : list.map((m) => ({ ...m, provider: name }))),
	});
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		router.close();
		storage.close();
		release();
	};
	// A limited client, in omp's words: the headers and billing options the caller sends are dropped.
	const scope: AuthGatewayClientScope = {
		name: account,
		limitsModels: true,
		allows: (m) => m.provider === provider || m.provider === name,
		allowsProvider: () => false,
		credentialSessionId: (_provider, session) => session,
		retain: () => () => {},
	};
	// Whatever fails from here on, the store is closed and the secrets are let go.
	try {
		const response = await router.route(request, "runner", scope);
		if (!response.body) {
			close();
			return response;
		}

		const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
		const streamed = response.headers.get("content-type")?.startsWith("text/event-stream");
		const until = Date.now() + HELD_AT_MOST;
		let held = "";
		let ended = false;
		// A provider that refuses says so first: held until it says something, so that the server is told by a status.
		while (!ended && Date.now() < until && (!streamed || firstWord(held) === undefined)) {
			const read = await reader.read();
			ended = read.done;
			held += read.value ?? "";
		}
		const data = streamed ? firstWord(held) : held;
		// Each form marks an error its own way.
		const refused = !response.ok || /"type":\s*"error"|^\s*\{"error"/.test(data ?? "");
		if (refused && (verdict.rejected || verdict.limitedUntil)) {
			await reader.cancel();
			close();
			const words = short(hide(wordsOf(data) ?? "", secrets));
			if (verdict.rejected) return failure(401, "authentication_error", words || "the provider refused this sign-in");
			// omp writes the wait the provider asked for in the words of the error.
			const asked = /retry-after-ms=(\d+)/.exec(data ?? "")?.[1];
			const wait = asked ? Number(asked) : verdict.limitedUntil! - Date.now();
			const seconds = Math.max(1, Math.ceil(wait / 1000));
			// Only a wait the provider stated is passed on: without one the store blocks for a guessed minute, and the
			// server would take that minute for an hour to start the work again.
			return failure(
				429,
				"rate_limit_error",
				words || "the limit of this account is reached",
				asked ? { "retry-after": `${seconds}` } : undefined,
			);
		}

		// Taken out line by line, since an answer arrives in lines and a token has no line break.
		let rest = held;
		const body = new ReadableStream<string>({
			async pull(controller) {
				for (;;) {
					const end = ended ? rest.length : rest.lastIndexOf("\n") + 1;
					if (end) {
						controller.enqueue(hide(rest.slice(0, end), secrets));
						rest = rest.slice(end);
						return;
					}
					if (ended) {
						close();
						controller.close();
						return;
					}
					try {
						const read = await reader.read();
						ended = read.done;
						rest += read.value ?? "";
					} catch (error) {
						close();
						throw error;
					}
				}
			},
			async cancel(reason) {
				await reader.cancel(reason);
				close();
			},
		});
		return new Response(body.pipeThrough(new TextEncoderStream()), response);
	} catch (error) {
		close();
		throw error;
	}
}
