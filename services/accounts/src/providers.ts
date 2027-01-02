/**
 * The providers a person can connect, made from omp's own rules, so that a new one appears with an omp update. What
 * omp does not say is written here, and a test fails when an id here is no longer one of omp's.
 */

import { loginRiskWarning } from "@oh-my-pi/pi-ai/registry/oauth";
import { authPolicyFor, authProviders, providerListedFrom } from "@oh-my-pi/pi-catalog/compat/auth";
import type { CompiledAuthProvider } from "@oh-my-pi/pi-catalog/compat/types";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";

export type Way = {
	/** The sign-in of omp. */
	id: string;
	/** What omp calls it, which tells two ways of one kind apart. */
	name: string;
	/**
	 * What the person does: paste a key; sign in on a page that returns to this device or whose address they paste;
	 * the same where only pasting works; type a code on a page; or steps the sign-in says one by one.
	 */
	way: "key" | "browser" | "paste" | "device" | "steps";
	/** What omp says of the risk to the person's own account, who has to say yes to it. */
	warning?: string | undefined;
	/** A setting the person has to switch on at the provider first, which the app says before they start. */
	setting?: string | undefined;
};

/** Why omp's provider is not an account a server can hold, in a code for the app to say. */
export type Unavailable = {
	code:
		| "disabled"
		| "own_server"
		| "cloud_credentials"
		| "on_machine"
		| "needs_address"
		| "other_program"
		| "runs_a_program"
		| "environment";
	/** omp's own words, when it switched the provider off. */
	words?: string;
};

export type Provider = {
	/** As omp names what it stores: several ways of signing in may share it. */
	provider: string;
	name: string;
	/** Paid by a plan that has a limit of its own, and not by use. */
	plan: boolean;
	/** The first is the one used; another takes its place only where it cannot work. Empty when unavailable. */
	ways: Way[];
	/** For an account of another kind, offered to who cannot get in with the first. */
	others: Way[];
	unavailable?: Unavailable | undefined;
};

/** omp says it of two providers (`loginSubscription`); these are plans too, by what they sell. */
export const PLANS: Record<string, true> = {
	"alibaba-coding-plan": true,
	"alibaba-token-plan": true,
	anthropic: true,
	cursor: true,
	devin: true,
	"devin-windsurf": true,
	firepass: true,
	"fireworks-nexus": true,
	"github-copilot": true,
	"gitlab-duo": true,
	"gitlab-duo-agent": true,
	"google-ai-ultra": true,
	"kimi-code": true,
	"kimi-code-global": true,
	"minimax-code": true,
	"minimax-code-cn": true,
	"muse-code": true,
	"openai-codex": true,
	perplexity: true,
	"stepfun-plan": true,
	"stepfun-plan-cn": true,
	"xai-oauth": true,
	"xiaomi-token-plan-ams": true,
	"xiaomi-token-plan-cn": true,
	"xiaomi-token-plan-sgp": true,
	zai: true,
	"zhipu-coding-plan": true,
};

/** Sign-ins of omp that a server cannot run for people, which nothing it declares tells. */
export const STOPPED: Record<string, Unavailable["code"]> = {
	// Reads the file another program left on the machine.
	"devin-cli": "other_program",
	// Reads a variable of the environment where the model is called.
	coreweave: "environment",
	// omp signs in and asks the model through Google's own program, which keeps the sign-in in a file and would have
	// to run on our server.
	"antigravity-cli": "runs_a_program",
};

/** ChatGPT's code works only for who switched it on in its security settings, and most have not. */
export const SETTINGS: Record<string, string> = { "openai-codex-device": "chatgpt_device_code" };

/**
 * Where omp has several sign-ins for one account, the one we use, followed by those that take its place only where it
 * cannot work. The person never chooses; why each is chosen is in the README. An account connected with a way that is
 * not here goes on working: it is renewed by its provider, not by its way.
 */
export const CHOSEN: Record<string, readonly string[]> = {
	anthropic: ["anthropic"],
	// The page needs this device to hear the browser come back; the code does not, and needs a setting of ChatGPT.
	"openai-codex": ["openai-codex", "openai-codex-device"],
	devin: ["devin"],
	zai: ["zai"],
};

/**
 * Accounts of another kind at the same provider, by the provider omp stores them under. They are never a choice before:
 * the sign-in offers them to who cannot get in with the first.
 */
export const OTHERS: Record<string, readonly string[]> = {
	devin: ["devin-windsurf"],
	kiro: ["kiro-github", "kiro-builder", "kiro-company", "kiro-key"],
};

/** `pi-ai` asks it in these words. */
const KIRO_METHOD = /^Select Kiro login method/;

/**
 * Questions of a sign-in that the person is not asked: a choice of method that we make, or one with a single answer
 * here. An id that is not a sign-in of omp is the one named by `of` with that question answered otherwise.
 */
export const SETTLED: Record<string, { of?: string; way: Way["way"]; asks: RegExp; answer: string }> = {
	// A company's own GitHub is an address the service refuses anyway.
	"github-copilot": { way: "device", asks: /^GitHub Enterprise URL/, answer: "" },
	// Kiro's own page takes only the kind of account the sign-in was started for.
	kiro: { way: "device", asks: KIRO_METHOD, answer: "google" },
	"kiro-github": { of: "kiro", way: "device", asks: KIRO_METHOD, answer: "github" },
	"kiro-builder": { of: "kiro", way: "device", asks: KIRO_METHOD, answer: "builder" },
	"kiro-company": { of: "kiro", way: "steps", asks: KIRO_METHOD, answer: "idc" },
	"kiro-key": { of: "kiro", way: "key", asks: KIRO_METHOD, answer: "api" },
};

const models = (id: string) => (getBundledModels(id as never) ?? []) as { baseUrl: string }[];

/** omp takes a key for it from the environment and has no sign-in of it: the key is asked for here. */
export function keyOnly(id: string): boolean {
	const policy = authPolicyFor(id);
	const url = models(id)[0]?.baseUrl;
	return (
		!!policy &&
		!policy.login &&
		!(policy.env && "hook" in policy.env) &&
		!policy.allowsMissingApiKey &&
		!!url &&
		!url.includes("{")
	);
}

function unavailable(policy: CompiledAuthProvider): Unavailable | undefined {
	if (policy.disabled) return { code: "disabled", words: policy.disabled };
	const stopped = STOPPED[policy.id];
	if (stopped) return { code: stopped };
	const login = policy.login;
	// omp's mark of a server without a key, and the gateways one installs oneself.
	if (login?.kind === "api-key" && (login.emptyFallback !== undefined || login.instructions?.includes("localhost")))
		return { code: "own_server" };
	if (login) return;
	if (policy.env && "hook" in policy.env) return { code: "cloud_credentials" };
	if (policy.allowsMissingApiKey) return { code: "on_machine" };
	if (!keyOnly(policy.id)) return { code: "needs_address" };
}

/** The sign-in of omp that the way `id` runs. */
export const signInOf = (id: string) => SETTLED[id]?.of ?? id;

function way(policy: CompiledAuthProvider, id = policy.id): Way {
	const login = policy.login;
	let kind: Way["way"] = "key";
	if (login?.kind === "oauth-code") {
		const back = login.callback.redirectUri?.value;
		kind = back && !/^https?:/.test(back) ? "paste" : "browser";
	} else if (login?.kind === "device-code" || policy.id === "openai-codex-device") kind = "device";
	else if (login?.kind === "custom") kind = "steps";
	return {
		id,
		name: policy.name,
		way: SETTLED[id]?.way ?? kind,
		warning: loginRiskWarning(policy.id),
		setting: SETTINGS[id],
	};
}

export function providers(): Provider[] {
	const grouped = new Map<string, CompiledAuthProvider[]>();
	for (const policy of authProviders()) {
		if ((providerListedFrom(policy.id) ?? 0) > Date.now()) continue;
		const stored = policy.storeAs ?? policy.id;
		grouped.set(stored, [...(grouped.get(stored) ?? []), policy]);
	}
	return [...grouped].map(([provider, policies]) => {
		const primary = policies.find((policy) => policy.id === provider) ?? policies[0]!;
		const usable = policies.filter((policy) => !unavailable(policy));
		// One way, also where omp gains a second before a choice is written: a test then asks for it.
		const chosen = CHOSEN[provider]?.map((id) => usable.find((policy) => policy.id === id)!) ?? [
			...(usable.includes(primary) ? [primary] : usable.slice(0, 1)),
		];
		return {
			provider,
			name: primary.name,
			plan: PLANS[provider] ?? !!primary.loginSubscription,
			ways: chosen.map((policy) => way(policy)),
			others: (OTHERS[provider] ?? []).map((id) => way(authPolicyFor(signInOf(id))!, id)),
			unavailable: usable.length ? undefined : unavailable(primary),
		};
	});
}

/** The sign-in named `id` and where omp stores what it gives, when a person can start it. */
export function findWay(id: string): { provider: string; way: Way } | undefined {
	const policy = authPolicyFor(signInOf(id));
	if (!policy || unavailable(policy) || (providerListedFrom(policy.id) ?? 0) > Date.now()) return;
	return { provider: policy.storeAs ?? policy.id, way: way(policy, id) };
}
