/* What the server lists about model accounts, for the tests of their page. */
import { NOW, world } from "./harness";

const way = (id: string, name: string, kind: string, more: object = {}) => ({
	id,
	name,
	way: kind,
	warning: null,
	setting: null,
	off: false,
	...more,
});
const provider = (id: string, name: string, plan: boolean, ways: object[], more: object = {}) => ({
	provider: id,
	name,
	plan,
	ways,
	unavailable: null,
	off: false,
	...more,
});

export const PROVIDERS = [
	provider("anthropic", "Anthropic (Claude Pro/Max)", true, [
		way("anthropic", "Anthropic (Claude Pro/Max)", "browser"),
		way("anthropic-long-lived", "Anthropic (Claude Pro/Max, 1-year token)", "browser"),
	]),
	provider("openai-codex", "ChatGPT Plus/Pro (Codex Subscription)", true, [
		way("openai-codex", "ChatGPT Plus/Pro (Codex Subscription)", "browser"),
		way("openai-codex-device", "ChatGPT Plus/Pro (Codex, headless/device)", "device", {
			setting: "chatgpt_device_code",
		}),
	]),
	provider("github-copilot", "GitHub Copilot", true, [way("github-copilot", "GitHub Copilot", "steps")]),
	provider("zai", "Z.AI (GLM Coding Plan)", true, [
		way("zai", "Z.AI (GLM Coding Plan · API key)", "key"),
		way("zai-coding-plan", "Z.AI (GLM Coding Plan · Sign in)", "paste"),
	]),
	provider("google-ai-ultra", "Sign in with Google (AI Ultra)", true, [
		way("google-ai-ultra", "Sign in with Google (AI Ultra)", "steps"),
	]),
	provider("deepseek", "DeepSeek", false, [way("deepseek", "DeepSeek", "key")]),
	provider("google", "Gemini API key", false, [way("google", "Gemini API key", "key")]),
	provider("qwen-portal", "Qwen Portal", false, [
		way("qwen-portal", "Qwen Portal", "key", { warning: "Qwen may close an account used from a server." }),
	]),
	provider("openrouter", "OpenRouter", false, [way("openrouter", "OpenRouter", "browser", { off: true })], {
		off: true,
	}),
	provider("amazon-bedrock", "Amazon Bedrock", false, [], {
		unavailable: { code: "cloud_credentials", words: null },
	}),
	provider("ollama", "Ollama (Local OpenAI-compatible)", false, [], {
		unavailable: { code: "own_server", words: null },
	}),
];

const account = (id: string, of: string, more: object = {}) => {
	const found = PROVIDERS.find((p) => p.provider === of) as (typeof PROVIDERS)[number];
	return {
		id,
		provider: of,
		name: found.name,
		label: null,
		way: of,
		connection: "sign_in",
		plan: found.plan,
		who: "luca@example.com",
		state: "ok",
		why: null,
		ends_at: null,
		limited_until: null,
		connected_at: NOW - 86_400_000 * 40,
		...more,
	};
};

export const ACCOUNTS = [
	account("a1", "anthropic"),
	account("a2", "anthropic", { label: "Studio Nord", who: "luca@studio-nord.example.com" }),
	account("a3", "openai-codex", { state: "expired", why: "invalid_grant" }),
	account("a4", "deepseek", { connection: "key", who: null, state: "limited", limited_until: NOW + 7_200_000 }),
	account("a5", "google", { connection: "key", who: null, state: "off" }),
	account("a6", "github-copilot"),
];

export const USAGE = {
	a1: {
		plan: "Max",
		limits: [
			{ label: "Claude 5 Hour", window: "5 Hour", used: 0.42, resets_at: NOW + 3_600_000 },
			{ label: "Claude 7 Day (Opus)", window: "7 Day", used: 0.07, resets_at: NOW + 86_400_000 * 3 },
		],
	},
	a4: { plan: null, limits: [{ label: "Spend cap", window: null, used: 1, resets_at: null }] },
	a6: "offline",
};

export const TEAM = { id: "s2", kind: "team", name: "Studio Nord", role: "member" };

export const models = (more: object = {}) =>
	world({
		spaces: [{ id: "s1", kind: "personal", name: "Luca", role: "owner" }, TEAM],
		providers: PROVIDERS,
		accounts: ACCOUNTS,
		usage: USAGE,
		...more,
	});

export const PAGE = "https://example.com/oauth/authorize?client_id=vera&state=s1";

/** A sign-in as the core follows it. */
export const signing = (more: object = {}, held: object = {}) => ({
	sign_in: {
		id: "g1",
		way: "anthropic",
		provider: "anthropic",
		replaces: null,
		version: 1,
		status: "working",
		show: null,
		ask: null,
		paste: false,
		rejected: false,
		progress: null,
		error: null,
		account: null,
		...more,
	},
	offline: false,
	listening: false,
	...held,
});

const page = (more: object = {}) => ({ url: PAGE, instructions: null, code: null, returns_to: null, ...more });
const browser = { show: page({ returns_to: "http://localhost:54545/callback" }), paste: true };

/** Every state a sign-in can be seen in. */
export const SIGN_INS = {
	contacting: signing(),
	browser: signing(browser, { listening: true }),
	"browser-not-listening": signing(browser),
	"paste-only": signing({ way: "zai-coding-plan", provider: "zai", show: page(), paste: true }),
	device: signing({
		way: "openai-codex-device",
		provider: "openai-codex",
		show: page({ code: "VERA-0042", instructions: "Enter code: VERA-0042" }),
	}),
	key: signing({
		way: "deepseek",
		provider: "deepseek",
		ask: { message: "Paste your DeepSeek API key", placeholder: "sk-...", allowEmpty: null, secret: true },
	}),
	email: signing({
		way: "github-copilot",
		provider: "github-copilot",
		ask: { message: "Enter your email address", placeholder: null, allowEmpty: null, secret: false },
	}),
	question: signing({
		way: "github-copilot",
		provider: "github-copilot",
		ask: { message: "GitHub Enterprise URL/domain", placeholder: "company.ghe.com", allowEmpty: true, secret: false },
	}),
	rejected: signing({ ...browser, rejected: true }),
	offline: signing(browser, { offline: true }),
	connected: signing({ status: "connected", account: "a1" }),
	cancelled: signing({ status: "cancelled" }),
	expired: signing({ status: "expired" }),
	refused: signing({ status: "failed", error: "Token exchange failed: 400 access_denied" }),
	interrupted: signing({ status: "failed", error: "interrupted" }),
	again: signing({ ...browser, provider: "openai-codex", way: "openai-codex", replaces: "a3" }),
};
