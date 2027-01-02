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
	others: [],
	unavailable: null,
	off: false,
	...more,
});

export const PROVIDERS = [
	provider("anthropic", "Anthropic (Claude Pro/Max)", true, [
		way("anthropic", "Anthropic (Claude Pro/Max)", "browser"),
	]),
	provider("openai-codex", "ChatGPT Plus/Pro (Codex Subscription)", true, [
		way("openai-codex", "ChatGPT Plus/Pro (Codex Subscription)", "browser"),
		way("openai-codex-device", "ChatGPT Plus/Pro (Codex, headless/device)", "device", {
			setting: "chatgpt_device_code",
		}),
	]),
	provider("github-copilot", "GitHub Copilot", true, [way("github-copilot", "GitHub Copilot", "device")]),
	provider("zai", "Z.AI (GLM Coding Plan)", true, [way("zai", "Z.AI (GLM Coding Plan · API key)", "key")]),
	provider("google-ai-ultra", "Sign in with Google (AI Ultra)", true, [
		way("google-ai-ultra", "Sign in with Google (AI Ultra)", "steps"),
	]),
	provider("deepseek", "DeepSeek", false, [way("deepseek", "DeepSeek", "key")]),
	provider("alibaba-coding-plan", "Alibaba Coding Plan", true, [
		way("alibaba-coding-plan", "Alibaba Coding Plan", "steps"),
	]),
	provider("kiro", "Kiro", false, [way("kiro", "Kiro", "device")], {
		others: [way("kiro-github", "Kiro", "device"), way("kiro-company", "Kiro", "steps")],
	}),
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
		same: null,
		renews: false,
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

const model = (account: string, provider: string, id: string, name: string, more: object = {}) => ({
	pick: { account, model: id },
	provider,
	name,
	account: null,
	state: "ready",
	back_at: null,
	by_use: false,
	...more,
});
const studio = { account: "Studio Nord" };
const paused = { state: "limited", back_at: NOW + 7_200_000, by_use: true };

/** What the accounts above have, as the server would show each model. */
export const OFFERED = [
	model("a1", "anthropic", "claude-opus-5-6", "Claude Opus 5.6", { account: "luca@example.com" }),
	model("a1", "anthropic", "claude-sonnet-5-6", "Claude Sonnet 5.6", { account: "luca@example.com" }),
	model("a1", "anthropic", "claude-haiku-5-5", "Claude Haiku 5.5", { account: "luca@example.com" }),
	model("a2", "anthropic", "claude-opus-5-6", "Claude Opus 5.6", studio),
	model("a2", "anthropic", "claude-sonnet-5-6", "Claude Sonnet 5.6", studio),
	model("a4", "deepseek", "deepseek-v4-pro", "DeepSeek V4 Pro", paused),
	model("a4", "deepseek", "deepseek-v4-flash", "DeepSeek V4 Flash", paused),
	model("a6", "github-copilot", "gpt-6.2-sol", "GPT-6.2 Sol"),
];

const pick = (account: string, id: string) => ({ account, model: id });
const each = (chat: object[], complex: object[], simple: object[]) => ({
	chat,
	complex,
	simple,
	reviewer: complex.toReversed(),
	check: simple,
});
const haiku = [pick("a1", "claude-haiku-5-5"), pick("a4", "deepseek-v4-flash")];
const sonnet = [pick("a1", "claude-sonnet-5-6"), pick("a2", "claude-sonnet-5-6"), pick("a6", "gpt-6.2-sol")];
const opus = [pick("a1", "claude-opus-5-6"), pick("a2", "claude-opus-5-6"), pick("a6", "gpt-6.2-sol")];

/** What each profile takes of them. */
export const PROFILES = {
	fast: each(sonnet, sonnet, haiku),
	balanced: each(sonnet, opus, haiku),
	best: each(opus, opus, sonnet),
};

export const models = (more: object = {}) =>
	world({
		spaces: [{ id: "s1", kind: "personal", name: "Luca", role: "owner" }, TEAM],
		providers: PROVIDERS,
		accounts: ACCOUNTS,
		offered: OFFERED,
		profiles: PROFILES,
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
	"paste-only": signing({ way: "gitlab-duo-agent", provider: "gitlab-duo-agent", show: page(), paste: true }),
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
	"other-account": signing({ status: "failed", error: "other_account", replaces: "a1" }),
	kiro: signing({ way: "kiro", provider: "kiro", show: page({ code: "VERA-0007" }) }),
	region: signing({
		way: "alibaba-coding-plan",
		provider: "alibaba-coding-plan",
		ask: {
			message: "Select Alibaba Coding Plan endpoint: 1=International (default), 2=China, 3=Custom — enter 1, 2, or 3",
			placeholder: "1",
			allowEmpty: null,
			secret: false,
		},
	}),
	interrupted: signing({ status: "failed", error: "interrupted" }),
	again: signing({ ...browser, provider: "openai-codex", way: "openai-codex", replaces: "a3" }),
};
