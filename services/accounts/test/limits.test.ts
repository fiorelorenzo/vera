import { expect, test } from "bun:test";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { model } from "../src/model";
import { InUse } from "../src/secrets";

/*
 * Where each plan says when it restarts: Claude and ChatGPT answer a limit in forms of their own, and the server must
 * get the same `Retry-After` from all of them, for a caller that streams and one that does not.
 */

const HOUR = 3600;
const now = () => Math.floor(Date.now() / 1000);

type Upstream = () => Response;

const claude =
	(headers: () => Record<string, string>): Upstream =>
	() =>
		Response.json(
			{
				type: "error",
				error: { type: "rate_limit_error", message: "This request would exceed your account's rate limit." },
			},
			{ status: 429, headers: { "x-should-retry": "false", ...headers() } },
		);

const limit = () => ({
	type: "usage_limit_reached",
	message: "The usage limit has been reached",
	plan_type: "plus",
	resets_at: now() + HOUR,
	resets_in_seconds: HOUR,
});

const events = (...sent: Record<string, unknown>[]) =>
	new Response(sent.map((data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});

const opened = { type: "response.created", response: { id: "r", status: "in_progress" } };

const ANSWERS: { says: string; provider: string; upstream: Upstream; waits: number | null }[] = [
	{
		says: "Claude, Retry-After beside its unified reset",
		provider: "anthropic",
		upstream: claude(() => ({
			"retry-after": `${HOUR}`,
			"anthropic-ratelimit-unified-status": "rejected",
			"anthropic-ratelimit-unified-reset": `${now() + HOUR}`,
		})),
		waits: HOUR,
	},
	{
		says: "Claude, retry-after-ms",
		provider: "anthropic",
		upstream: claude(() => ({ "retry-after-ms": `${HOUR * 1000}` })),
		waits: HOUR,
	},
	{
		says: "Claude, the unified reset alone",
		provider: "anthropic",
		upstream: claude(() => ({
			"anthropic-ratelimit-unified-status": "rejected",
			"anthropic-ratelimit-unified-reset": `${now() + HOUR}`,
		})),
		waits: HOUR,
	},
	{
		says: "Claude, no hour",
		provider: "anthropic",
		upstream: claude(() => ({})),
		waits: null,
	},
	{
		says: "Claude, a burst refused while the plan has room",
		provider: "anthropic",
		upstream: claude(() => ({
			"anthropic-ratelimit-unified-status": "allowed",
			"anthropic-ratelimit-unified-reset": `${now() + HOUR}`,
		})),
		waits: null,
	},
	{
		says: "ChatGPT, resets_at in the body of a 429",
		provider: "openai-codex",
		upstream: () => Response.json({ error: limit() }, { status: 429 }),
		waits: HOUR,
	},
	{
		says: "ChatGPT, the reset of its spent window in the headers",
		provider: "openai-codex",
		upstream: () =>
			Response.json(
				{ error: { type: "usage_limit_reached", message: "The usage limit has been reached" } },
				{
					status: 429,
					headers: {
						"x-codex-primary-used-percent": "100",
						"x-codex-primary-window-minutes": "300",
						"x-codex-primary-reset-at": `${now() + HOUR}`,
					},
				},
			),
		waits: HOUR,
	},
	{
		says: "ChatGPT, a response that fails in the stream",
		provider: "openai-codex",
		upstream: () => events(opened, { type: "response.failed", response: { status: "failed", error: limit() } }),
		waits: HOUR,
	},
	{
		says: "ChatGPT, an error in the stream",
		provider: "openai-codex",
		upstream: () => events(opened, { type: "error", error: limit() }),
		waits: HOUR,
	},
];

/** What the server is answered when the provider answers a model call with `upstream`. */
async function asked(provider: string, upstream: Upstream, stream: boolean) {
	const bundled = getBundledModels(provider as never) as { id: string }[];
	const id = bundled.find((m) => /^(claude-sonnet|gpt-5)/.test(m.id))?.id;
	const claims = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" }, exp: now() + HOUR }),
	).toString("base64url");
	const fake = async (input: string | URL | Request) =>
		/\/(messages|responses)(\?|$)/.test(String(input instanceof Request ? input.url : input))
			? upstream()
			: new Response("", { status: 404 });
	const answer = await model(
		{
			provider,
			name: provider,
			account: `${provider} ${stream} ${Math.random()}`,
			credential: {
				type: "oauth",
				access: provider === "anthropic" ? "sk-ant-oat01-standin" : `standin.${claims}.standin`,
				refresh: "standin-refresh",
				expires: Date.now() + HOUR * 1000,
				accountId: "acct",
			},
			request: new Request("http://accounts/v1/chat/completions", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: `${provider}/${id}`, stream, messages: [{ role: "user", content: "Ciao" }] }),
			}),
		},
		Object.assign(fake, { preconnect: fetch.preconnect }),
		new InUse(),
	);
	await answer.text();
	return { status: answer.status, waits: answer.headers.get("retry-after") };
}

for (const { says, provider, upstream, waits } of ANSWERS)
	for (const stream of [true, false])
		test(`${says}, ${stream ? "streamed" : "whole"}`, async () => {
			const answer = await asked(provider, upstream, stream);
			expect(answer.status).toBe(429);
			if (waits === null) expect(answer.waits).toBeNull();
			else {
				// Minutes are what ChatGPT's words keep of its hour.
				expect(Number(answer.waits)).toBeGreaterThan(waits - 90);
				expect(Number(answer.waits)).toBeLessThanOrEqual(waits + 30);
			}
		}, 30_000);
