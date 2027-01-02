/**
 * Stand-in providers: one server on 127.0.0.1 that plays every provider omp knows, so that omp's own sign-in
 * code runs end to end with no real account. `reroute` sends a process's calls to it, and nothing leaves the machine.
 *
 * A request arrives as `/<real host>/<real path>`. Where omp's rules describe a flow, the names of the fields
 * are taken from those rules; the flows omp writes by hand are played one by one below.
 */

import http2 from "node:http2";
import { authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import {
	AgentClientMessageSchema,
	AgentServerMessageSchema,
	BidiAppendRequestSchema,
	BidiRequestIdSchema,
	ConversationStateStructureSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { ExchangePKCEAuthorizationCodeResponseSchema } from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";

/**
 * Makes every call of this process that would leave the machine go to the stand-in instead. The function it
 * returns must also be given to omp where it takes one: it reaches some providers without the global `fetch`.
 */
export function reroute(standIn: string): typeof fetch {
	const real = globalThis.fetch;
	const routed = (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return real(input, init);
		const there = `${standIn}/${url.host}${url.pathname}${url.search}`;
		return real(input instanceof Request ? new Request(there, input) : there, init);
	};
	// Cursor falls back to plain requests when a server does not speak HTTP/2, and those reach the stand-in.
	http2.connect = () => {
		throw Object.assign(new Error("h2 is not supported"), { code: "ERR_HTTP2_ERROR" });
	};
	// The door is still the way out of `fetch`; without these names Cursor asks `http2` directly, which falls back.
	for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) delete process.env[name];
	const replaced = Object.assign(routed, { preconnect: () => {} }) as typeof fetch;
	globalThis.fetch = replaced;
	return replaced;
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
let serial = 0;

/** A token of the stand-in says whose it is, so a check can tell which person's account reached a provider. */
export function accessToken(account: string, seconds: number): string {
	const email = `${account}@example.com`;
	const claims = {
		sub: account,
		user_id: account,
		authId: account,
		email,
		n: ++serial,
		exp: Math.floor(Date.now() / 1000) + seconds,
		"https://api.openai.com/auth": { chatgpt_account_id: `acct-${account}`, chatgpt_plan_type: "plus" },
		"https://api.openai.com/profile": { email },
	};
	return `${b64({ alg: "none" })}.${b64(claims)}.standin`;
}

export const refreshToken = (account: string) => `rt.${account}.${crypto.randomUUID()}`;

/** Whose a bearer is: a token of ours, or a key such as `key-sara`. */
export function accountOf(bearer: string): string {
	const payload = bearer.split(".")[1];
	if (payload) return JSON.parse(Buffer.from(payload, "base64url").toString()).sub;
	return bearer.split(/[-_]/).at(-1) ?? "";
}

type Json = Record<string, unknown>;

function put(body: Json, path: string | undefined, value: unknown): void {
	if (!path || value === undefined) return;
	const keys = path.split(".");
	let at = body;
	for (const key of keys.slice(0, -1)) {
		at[key] ??= {};
		at = at[key] as Json;
	}
	at[keys.at(-1)!] = value;
}

const policies = authProviders();
/** Every place where a rule of omp looks for a field of a token answer. */
const credentialMaps = policies.flatMap((policy) => {
	const login = policy.login;
	const first = login?.kind === "oauth-code" || login?.kind === "device-code" ? [login.credential] : [];
	return policy.refresh?.kind === "request" ? [...first, policy.refresh.credential] : first;
});
/** Models a key check may ask the list for. */
const checkedModels = [
	...new Set(
		policies.flatMap((policy) =>
			policy.login?.kind === "api-key" && policy.login.validate && "model" in policy.login.validate
				? [policy.login.validate.model as string]
				: [],
		),
	),
];

export type Call = {
	host: string;
	path: string;
	bearer: string;
	account: string;
	/** What was sent. */
	body: string;
	/** Whose call the probe of the test last saw with the same words, in the process that made this one. */
	probe: string;
};

export class StandIn {
	/** What the checks can change while it runs. */
	settings = {
		/** Life of the access tokens it gives. */
		tokenSeconds: 3600,
		/** Life of a device code. */
		deviceSeconds: 600,
		/** The provider no longer renews: `invalid_grant`. */
		refuseRefresh: false,
		/** How long a renewal takes at the provider. */
		slowRefreshMs: 0,
		/** How long a model keeps silent before its answer begins. */
		thinkMs: 0,
		/** A model answer drips for this long. */
		slowMs: 0,
		/** A model call is refused with the bearer quoted back, as a careless provider could. */
		quoteBearer: false,
		/** A model call with one of these bearers is refused with 401, as one taken back by the provider. */
		refusedBearers: [] as string[],
		/** The plan's limit is reached: model calls get 429. */
		limited: false,
		/**
		 * Model calls of an account, by its name, fail with this status: with `mid`, only those that carry what a tool
		 * answered, which is in the middle of a turn whatever else asks the account meanwhile, as for a title.
		 */
		failing: {} as Record<string, { status: 401 | 404 | 429 | 503; mid?: boolean; retryAfter?: number }>,
		/** How long the list of an account's models, by its name, takes to come. */
		slowLists: {} as Record<string, number>,
		/** Model answers send far more than a reader that stopped reading holds, and then stay open. */
		flood: false,
	};
	/** Model calls received, and renewals granted. */
	calls: Call[] = [];
	/** Model calls that arrived, counted before the model thinks. */
	asked = 0;
	renewals: string[] = [];
	/** Renewals whose caller hung up before the answer: the old token spent, the new one received by nobody. */
	renewalsLost = 0;
	/** Model answers the other side gave up on before the end. */
	abandoned = 0;
	/** Every secret given out, for a check that none is kept or logged. */
	issued = new Set<string>();
	/** Set by whoever starts the world, and read at `/__control`. */
	facts: unknown;

	/** The answers of Cursor under way, by request id. */
	#runs = new Map<string, ReturnType<typeof Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>>>();
	#codes = new Map<string, { account: string; params: URLSearchParams }>();
	#approvals: { shown: string; account: string }[] = [];
	#spent = new Set<string>();
	#server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, fetch: (request) => this.#answer(request) });

	get url(): string {
		return `http://127.0.0.1:${this.#server.port}`;
	}

	stop(): void {
		void this.#server.stop(true);
	}

	/** The person approves, on the provider's own page, the sign-in that `shown` (address and words) points at. */
	approve(shown: string, account: string): void {
		this.#approvals.push({ shown, account });
	}

	/** Who approved the sign-in named by a user code, a login id or a process id. */
	#approved(name: string): string | undefined {
		return name ? this.#approvals.find((a) => a.shown.includes(name))?.account : undefined;
	}

	/** The person's browser opens a sign-in page, signs in as `account`, and is sent back: the address it is sent to. */
	async browse(authUrl: string, account: string): Promise<string> {
		const url = new URL(authUrl);
		url.searchParams.set("standin_account", account);
		const answer = await fetch(`${this.url}/${url.host}${url.pathname}${url.search}`, { redirect: "manual" });
		const back = answer.headers.get("location");
		if (!back) throw new Error(`no way back from ${url.host}${url.pathname}: ${answer.status}`);
		return back;
	}

	#access(account: string, seconds: number): string {
		const token = accessToken(account, seconds);
		this.issued.add(token);
		return token;
	}

	#tokens(account: string, body: Json = {}): Json {
		const seconds = this.settings.tokenSeconds;
		const refresh = refreshToken(account);
		this.issued.add(refresh);
		const values = {
			access: this.#access(account, seconds),
			refresh,
			email: `${account}@example.com`,
			accountId: account,
			orgId: `org-${account}`,
			orgName: "Studio Nord",
			projectId: "studio-nord",
		};
		for (const map of credentialMaps) {
			for (const [name, value] of Object.entries(values)) put(body, map[name as "access"]?.path, value);
			if (map.expires.mode === "seconds") {
				put(body, map.expires.path, seconds);
				put(body, map.expires.fromPath, Math.floor(Date.now() / 1000));
			}
			if (map.expires.mode === "timestamp")
				put(body, map.expires.path, new Date(Date.now() + seconds * 1000).toISOString());
		}
		return Object.assign(body, {
			access_token: values.access,
			refresh_token: values.refresh,
			expires_in: seconds,
			token_type: "Bearer",
		});
	}

	#device(host: string): Json {
		const code = `VERA-${String(++serial).padStart(4, "0")}`;
		return {
			device_code: `dc.${code}`,
			user_code: code,
			device_auth_id: `dc.${code}`,
			verification_uri: `https://${host}/device`,
			verification_uri_complete: `https://${host}/device?user_code=${code}`,
			interval: 1,
			expires_in: this.settings.deviceSeconds,
			deviceCode: `dc.${code}`,
			userCode: code,
			verificationUriComplete: `https://${host}/device?user_code=${code}`,
			expiresIn: this.settings.deviceSeconds,
			intervalInMilliseconds: 1000,
			expiresInMilliseconds: this.settings.deviceSeconds * 1000,
		};
	}

	async #answer(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const [, host = "", ...rest] = url.pathname.split("/");
		const path = `/${rest.join("/")}`;
		const bearer = (request.headers.get("authorization") ?? request.headers.get("x-api-key") ?? "").replace(
			/^(Bearer|token) /i,
			"",
		);
		let raw = "";
		let bytes = new Uint8Array();
		if (request.method !== "GET") {
			// omp compresses a long conversation.
			const encoding = request.headers.get("content-encoding");
			bytes = new Uint8Array(await request.arrayBuffer());
			const plain =
				encoding === "zstd" ? Bun.zstdDecompressSync(bytes) : encoding === "gzip" ? Bun.gunzipSync(bytes) : bytes;
			raw = new TextDecoder().decode(plain);
		}
		let body: Record<string, any> = {};
		if (raw.startsWith("{")) body = JSON.parse(raw);
		else if (raw) body = Object.fromEntries(new URLSearchParams(raw));
		const json = (value: unknown, status = 200, headers?: Record<string, string>) =>
			Response.json(value, { status, ...(headers && { headers }) });
		const query = url.searchParams;
		// Not a provider: what a test in another process says and asks.
		if (host === "__control") return json(await this.#control(body));
		// What a Claude plan has left.
		if (host === "api.anthropic.com" && path === "/api/oauth/usage") {
			const resets_at = new Date(Date.now() + 3_600_000).toISOString();
			return json({ five_hour: { utilization: 42, resets_at }, seven_day: { utilization: 7, resets_at } });
		}

		// The sign-in page itself, with the person already signed in as `standin_account`.
		const back = query.get("redirect_uri") ?? query.get("callback_url");
		const account = query.get("standin_account");
		if (back && account) {
			const code = `code.${crypto.randomUUID()}`;
			this.#codes.set(code, { account, params: query });
			const target = new URL(back);
			target.searchParams.set("code", code);
			if (query.get("state")) target.searchParams.set("state", query.get("state")!);
			return new Response(null, { status: 302, headers: { location: target.href } });
		}

		// Cursor's model, in plain requests: one holds the answer open, the others carry what the client says.
		if (host === "api2.cursor.sh" && path === "/agent.v1.AgentService/RunSSE") {
			const id = fromBinary(BidiRequestIdSchema, bytes.subarray(5)).requestId;
			const run = this.#run(id);
			const answer = new ReadableStream<Uint8Array>({ start: (controller) => run.resolve(controller) });
			return new Response(answer, { headers: { "content-type": "application/connect+proto" } });
		}
		if (host === "api2.cursor.sh" && path === "/aiserver.v1.BidiService/BidiAppend") {
			const append = fromBinary(BidiAppendRequestSchema, bytes);
			const said = fromBinary(AgentClientMessageSchema, append.dataBinary!).message;
			if (said.case === "runRequest")
				await this.#cursor(append.requestId!.requestId, bearer, said.value.conversationState!);
			return new Response(new Uint8Array(), { headers: { "content-type": "application/proto" } });
		}

		// Flows omp writes by hand.
		if (host === "api2.cursor.sh" && path === "/auth/poll") {
			const who = this.#approved(query.get("uuid")!);
			const token = who && this.#tokens(who);
			return token ? json({ accessToken: token.access_token, refreshToken: token.refresh_token }) : json({}, 404);
		}
		if (path.endsWith("/GetMe")) return json({ authId: accountOf(bearer), email: `${accountOf(bearer)}@example.com` });
		if (path === "/api/accounts/deviceauth/token") {
			const who = this.#approved(body.user_code);
			if (!who) return json({}, 403);
			const code = `code.${crypto.randomUUID()}`;
			this.#codes.set(code, { account: who, params: new URLSearchParams() });
			return json({ authorization_code: code, code_verifier: "standin" });
		}
		if (path === "/api/auth/csrf") return json({ csrfToken: "standin" });
		if (path === "/api/auth/signin-email") return json({});
		if (path === "/api/auth/signin-otp") {
			if (body.otp !== "123456") return json({ text: "wrong code" }, 401);
			return json({ status: "success", token: this.#access(body.email.split("@")[0], 86_400) });
		}
		if (host === "api.kilo.ai" && path === "/api/device-auth/codes") {
			const device = this.#device(host);
			return json({ code: device.user_code, verificationUrl: device.verification_uri, expiresIn: device.expires_in });
		}
		if (host === "api.kilo.ai") {
			const who = this.#approved(path.split("/").at(-1)!);
			return who ? json({ status: "approved", token: this.#access(who, 86_400) }) : json({}, 202);
		}
		if (path === "/api/vibe/sign-in") {
			const id = crypto.randomUUID();
			return json({
				process_id: id,
				sign_in_url: `https://console.mistral.ai/vibe/approve?process=${id}`,
				poll_url: `https://console.mistral.ai/api/vibe/sign-in/${id}`,
				expires_at: new Date(Date.now() + this.settings.deviceSeconds * 1000).toISOString(),
			});
		}
		if (path.startsWith("/api/vibe/sign-in/")) {
			const id = path.split("/")[4]!;
			const who = this.#approved(id);
			if (path.endsWith("/exchange")) return json({ api_key: `key-${who}` });
			return json(who ? { status: "completed", exchange_token: "standin" } : { status: "pending" });
		}
		if (path === "/muse-code/key") {
			const who = accountOf(bearer);
			return json({ api_key: `key-${who}`, user_id: who, user_email: `${who}@example.com`, is_subs_active: true });
		}
		// Z.ai wraps every answer in an envelope with its own code.
		const zai = (data: unknown) => json({ code: 200, data });
		if (path === "/api/auth/z/login") return zai({ access_token: this.#access(accountOf(body.token), 86_400) });
		if (path.startsWith("/api/biz/")) {
			if (path.endsWith("/getCustomerInfo")) {
				const projects = [{ projectId: "p1", isDefault: true }];
				return zai({ organizations: [{ organizationId: "o1", isDefault: true, projects }] });
			}
			const expiresIn = this.settings.tokenSeconds;
			if (path.endsWith("/access_tokens"))
				return zai({ accessToken: this.#access(accountOf(bearer), expiresIn), expiresIn });
			return zai(request.method === "GET" ? [] : { apiKey: "key-id-1" });
		}
		if (path.endsWith("/ExchangePKCEAuthorizationCode")) {
			// Protobuf: the code is readable inside the bytes.
			const code = /code\.[0-9a-f-]{36}/.exec(raw)?.[0] ?? "";
			const who = this.#codes.get(code)?.account ?? "";
			const answer = create(ExchangePKCEAuthorizationCodeResponseSchema, { apiKey: `sk-ws-${who}` });
			return new Response(toBinary(ExchangePKCEAuthorizationCodeResponseSchema, answer), {
				headers: { "content-type": "application/proto" },
			});
		}
		if (host.startsWith("oidc.") && path === "/client/register")
			return json({ clientId: "standin", clientSecret: "standin" });
		if (
			path === "/oauth/device/poll" ||
			(host.startsWith("oidc.") && path === "/token" && body.grantType !== "refresh_token")
		) {
			const who = this.#approved(String(body.deviceCode).slice(3));
			if (!who) {
				return path === "/token"
					? json({ error: "authorization_pending" }, 400)
					: json({ status: "authorization_pending" });
			}
			const token = this.#tokens(who);
			return json({ accessToken: token.access_token, refreshToken: token.refresh_token, expiresIn: token.expires_in });
		}
		if (host.startsWith("management.")) {
			// Keys of the stand-in belong to one region, as real ones do.
			if (!host.startsWith("management.us-east-1.")) return json({}, 403);
			if (request.headers.get("x-amz-target")?.endsWith("ListAvailableProfiles")) {
				const arn = "arn:aws:codewhisperer:us-east-1:111122223333:profile/STANDIN";
				return json({ profiles: [{ arn, profileName: "Studio Nord" }] });
			}
			const tokenLimits = { maxInputTokens: 1000, maxOutputTokens: 1000 };
			return json({ models: [{ modelId: "standin", tokenLimits }] });
		}
		if (path === "/.well-known/openid-configuration") {
			return json({
				authorization_endpoint: `https://${host}/oauth2/auth`,
				token_endpoint: `https://${host}/oauth2/token`,
			});
		}

		// The token endpoint of every other flow.
		const grant = body.grant_type ?? body.grantType;
		if (grant === "refresh_token") {
			const token = String(body.refresh_token ?? body.refreshToken);
			// A renewal token works once, as with providers that rotate them.
			if (this.settings.refuseRefresh || !token.startsWith("rt.") || this.#spent.has(token))
				return json({ error: "invalid_grant" }, 400);
			this.#spent.add(token);
			const who = token.split(".")[1]!;
			this.renewals.push(who);
			await Bun.sleep(this.settings.slowRefreshMs || 100);
			if (request.signal.aborted) this.renewalsLost++;
			const answer = this.#tokens(who);
			return json({
				...answer,
				accessToken: answer.access_token,
				refreshToken: answer.refresh_token,
				expiresIn: answer.expires_in,
			});
		}
		if (body.device_code) {
			const who = this.#approved(String(body.device_code).slice(3));
			return who ? json(this.#tokens(who)) : json({ error: "authorization_pending" }, 400);
		}
		if (body.code) {
			const known = this.#codes.get(body.code);
			if (!known) return json({ error: "invalid_grant" }, 400);
			const challenge = known.params.get("code_challenge");
			if (challenge) {
				const digest = Buffer.from(new Bun.CryptoHasher("sha256").update(body.code_verifier ?? "").digest());
				if (digest.toString("base64url") !== challenge) return json({ error: "invalid_grant" }, 400);
			}
			this.#codes.delete(body.code);
			const answer = this.#tokens(known.account);
			// OpenRouter's answer is a key; Google's carries a signed statement of who it is.
			if (host === "openrouter.ai") return json({ ...answer, key: `sk-or-${known.account}` });
			answer.scope = known.params.get("scope") ?? undefined;
			answer.id_token = `${b64({ alg: "none" })}.${b64({
				iss: "https://accounts.google.com",
				aud: known.params.get("client_id"),
				nonce: known.params.get("nonce"),
				exp: Math.floor(Date.now() / 1000) + 3600,
				sub: known.account,
				email: `${known.account}@example.com`,
			})}.standin`;
			return json(answer);
		}
		if (request.method === "POST" && path.includes("device") && !grant) return json(this.#device(host));

		// Model calls, and the small calls a key is checked with.
		const model = /\/(chat\/completions|messages|responses)$/.exec(path)?.[1];
		if (model) {
			if (bearer.includes("bad")) {
				const message = this.settings.quoteBearer ? `wrong key: ${bearer}` : "wrong key";
				return json({ error: { message } }, 401);
			}
			this.asked++;
			if (this.settings.thinkMs) await Bun.sleep(this.settings.thinkMs);
			if (body.stream)
				return this.#model(host, path, model, bearer, request.signal, raw, request.headers.get("x-probe") ?? "");
			return json({ id: "standin", choices: [{ message: { role: "assistant", content: "ok" } }], content: [] });
		}
		if (path.endsWith("/models")) {
			if (bearer.includes("bad")) {
				const message = this.settings.quoteBearer ? `wrong key: ${bearer}` : "wrong key";
				return json({ error: { message } }, 401);
			}
			await Bun.sleep(this.settings.slowLists[accountOf(bearer)] ?? 0);
			return json({ object: "list", data: checkedModels.map((id) => ({ id, object: "model" })) });
		}
		// Who a token belongs to, and everything a sign-in asks on the side.
		const who = bearer ? accountOf(bearer) : "";
		return json({
			sub: who,
			id: who,
			email: `${who}@example.com`,
			oauth_account: { account_uuid: who, account_email: `${who}@example.com` },
		});
	}

	async #control(body: Record<string, any>): Promise<unknown> {
		if (body.browse) return { back: await this.browse(body.browse.url, body.browse.account) };
		if (body.approve) this.approve(body.approve.shown, body.approve.account);
		if (body.settings) Object.assign(this.settings, body.settings);
		const { calls, asked, renewals, renewalsLost, abandoned, issued, facts } = this;
		return { calls, asked, renewals, renewalsLost, abandoned, issued: [...issued], facts };
	}

	#run(id: string) {
		let run = this.#runs.get(id);
		if (!run) {
			run = Promise.withResolvers();
			this.#runs.set(id, run);
		}
		return run;
	}

	/** Answers one turn, and gives a checkpoint of the conversation that says whose it is, as Cursor keeps one. */
	async #cursor(id: string, bearer: string, state: Record<string, any>): Promise<void> {
		const account = accountOf(bearer);
		const body = JSON.stringify(state.previousWorkspaceUris);
		this.calls.push({ host: "api2.cursor.sh", path: "/run", bearer, account, body, probe: "" });
		const frame = (flags: number, payload: Uint8Array) => {
			const framed = new Uint8Array(5 + payload.length);
			framed[0] = flags;
			new DataView(framed.buffer).setUint32(1, payload.length);
			framed.set(payload, 5);
			return framed;
		};
		const message = (value: object) =>
			frame(0, toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, { message: value as never })));
		const update = (value: object) => message({ case: "interactionUpdate", value: { message: value } });
		const kept = create(ConversationStateStructureSchema, {
			...state,
			previousWorkspaceUris: [`file:///seen-by-${account}`],
		});
		const answer = await this.#run(id).promise;
		answer.enqueue(update({ case: "textDelta", value: { text: `hello from ${account}` } }));
		answer.enqueue(message({ case: "conversationCheckpointUpdate", value: kept }));
		answer.enqueue(update({ case: "turnEnded", value: {} }));
		answer.enqueue(frame(2, new TextEncoder().encode("{}")));
		answer.close();
	}

	#model(
		host: string,
		path: string,
		api: string,
		bearer: string,
		signal: AbortSignal,
		body: string,
		probe: string,
	): Response {
		const account = accountOf(bearer);
		this.calls.push({ host, path, bearer, account, body, probe });
		if (this.settings.refusedBearers.includes(bearer))
			return Response.json({ error: { type: "authentication_error", message: "token revoked" } }, { status: 401 });
		if (this.settings.limited)
			return Response.json(
				{ error: { type: "rate_limit_error", message: "usage limit reached" } },
				{ status: 429, headers: { "retry-after": "120" } },
			);
		if (this.settings.quoteBearer)
			return Response.json(
				{ error: { type: "invalid_request_error", message: `rejected ${bearer}` } },
				{ status: 400 },
			);
		const failing = this.settings.failing[account];
		if (failing && (!failing.mid || body.includes('"tool_result"'))) {
			const type = { 401: "authentication_error", 404: "not_found_error", 429: "rate_limit_error", 503: "api_error" };
			const message = {
				401: "token revoked",
				404: "model: not found",
				429: "usage limit reached",
				503: "overloaded",
			};
			return Response.json(
				{ error: { type: type[failing.status], message: message[failing.status] } },
				{
					status: failing.status,
					// A negative wait is a provider that states none.
					...(failing.status === 429 &&
						(failing.retryAfter ?? 0) >= 0 && { headers: { "retry-after": `${failing.retryAfter ?? 120}` } }),
				},
			);
		}
		const words = `hello from ${account}`;
		const sse = (event: string | undefined, data: unknown) =>
			`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`;
		let chunks: string[];
		let drip: string;
		// Words that ask to read a file make Claude read it first, with the tool as the request names it.
		const asked = api === "messages" ? /@@read ([^\s"\\]+)/.exec(body)?.[1] : undefined;
		// Only what omp itself sent reaches here, and only a request that names the words is parsed.
		const sent: { tools?: { name: string }[] } = asked && !body.includes('"tool_result"') ? JSON.parse(body) : {};
		const read = sent.tools?.find((t) => /read$/i.test(t.name))?.name;
		if (read) {
			const usage = { input_tokens: 1, output_tokens: 1 };
			return new Response(
				[
					sse("message_start", {
						type: "message_start",
						message: { id: "msg", type: "message", role: "assistant", model: "standin", content: [], usage },
					}),
					sse("content_block_start", {
						type: "content_block_start",
						index: 0,
						content_block: { type: "tool_use", id: `toolu_${this.calls.length}`, name: read, input: {} },
					}),
					sse("content_block_delta", {
						type: "content_block_delta",
						index: 0,
						delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: asked }) },
					}),
					sse("content_block_stop", { type: "content_block_stop", index: 0 }),
					sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage }),
					sse("message_stop", { type: "message_stop" }),
				].join(""),
				{ headers: { "content-type": "text/event-stream" } },
			);
		}
		if (path.endsWith("/codex/responses")) {
			// ChatGPT's own form, which omp speaks for a ChatGPT sign-in.
			const item = {
				type: "message",
				id: "item",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: words }],
			};
			const event = (type: string, data: object) => sse(type, { type, ...data });
			drip = event("response.output_text.delta", { output_index: 0, content_index: 0, delta: "." });
			chunks = [
				event("response.created", { response: { id: "resp" } }),
				event("response.output_item.added", { output_index: 0, item: { ...item, content: [] } }),
				event("response.content_part.added", {
					output_index: 0,
					content_index: 0,
					part: { type: "output_text", text: "" },
				}),
				event("response.output_text.delta", { output_index: 0, content_index: 0, delta: words }),
				event("response.output_item.done", { output_index: 0, item }),
				event("response.completed", {
					response: { id: "resp", status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
				}),
			];
		} else if (api === "messages") {
			const delta = (text: string) =>
				sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
			const usage = { input_tokens: 1, output_tokens: 1 };
			drip = delta(".");
			chunks = [
				sse("message_start", {
					type: "message_start",
					message: { id: "msg", type: "message", role: "assistant", model: "standin", content: [], usage },
				}),
				sse("content_block_start", {
					type: "content_block_start",
					index: 0,
					content_block: { type: "text", text: "" },
				}),
				delta(words),
				sse("content_block_stop", { type: "content_block_stop", index: 0 }),
				sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage }),
				sse("message_stop", { type: "message_stop" }),
			];
		} else {
			const chunk = (delta: unknown, finish: string | null) =>
				sse(undefined, {
					id: "c",
					object: "chat.completion.chunk",
					created: 0,
					model: "standin",
					choices: [{ index: 0, delta, finish_reason: finish }],
				});
			drip = chunk({ content: "." }, null);
			chunks = [chunk({ role: "assistant", content: words }, null), chunk({}, "stop"), "data: [DONE]\n\n"];
		}
		const headers = { "content-type": "text/event-stream" };
		const slow = this.settings.slowMs;
		const flood = this.settings.flood;
		if (!slow && !flood) return new Response(chunks.join(""), { headers });
		// The start of the answer, then a dot every 100 ms until the time is up or the caller hangs up.
		const head = chunks.slice(0, api === "messages" ? 3 : 1);
		const tail = chunks.slice(head.length);
		const until = Date.now() + slow;
		const filler = drip.replace('"."', `"${".".repeat(65_536)}"`);
		let flooded = 0;
		let open = true;
		const gone = () => {
			if (!open) return;
			open = false;
			this.abandoned++;
		};
		signal.addEventListener("abort", gone);
		const stream = new ReadableStream<string>({
			start: (controller) => controller.enqueue(head.join("")),
			pull: async (controller) => {
				if (flood) {
					if (flooded++ < 192) return controller.enqueue(filler);
					// Nothing more, and no end: only the caller's hanging up ends it.
					return Promise.withResolvers<void>().promise;
				}
				await Bun.sleep(100);
				if (!open) return;
				if (Date.now() < until) return controller.enqueue(drip);
				open = false;
				controller.enqueue(tail.join(""));
				controller.close();
			},
			cancel: gone,
		});
		return new Response(stream.pipeThrough(new TextEncoderStream()), { headers });
	}
}

/**
 * A library that keeps something in a module of its own, by what was said, as omp keeps Cursor's conversations: whose
 * call was there last goes with each request to the stand-in.
 */
const kept = new Map<string, string>();
export function probed(upstream: typeof fetch): typeof fetch {
	return Object.assign(
		async (input: string | URL | Request, init?: RequestInit) => {
			const request = new Request(input, init);
			const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? request.headers.get("x-api-key");
			const text = await request.clone().text();
			if (bearer && text.includes("the same words")) {
				request.headers.set("x-probe", kept.get("the same words") ?? "");
				kept.set("the same words", accountOf(bearer));
			}
			return upstream(request);
		},
		{ preconnect: () => {} },
	) as typeof fetch;
}
