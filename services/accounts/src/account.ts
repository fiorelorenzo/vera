/**
 * What is done with one account of one person, whose credential comes with each request and is kept nowhere: omp's
 * store for it lives in memory, as long as the request.
 */
import { Database } from "bun:sqlite";
import { mergeRefreshedCredential, oauthRefreshSkewMs } from "@oh-my-pi/pi-ai/auth/refresh";
import { type AuthCredential, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { isDefinitiveOAuthFailure, status } from "@oh-my-pi/pi-ai/error";
import { refreshProviderOAuthToken } from "@oh-my-pi/pi-ai/registry/oauth";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry/registry";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { resolveUsedFraction, usageSubscriptionPlan } from "@oh-my-pi/pi-ai/usage";
import { createModelManager } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { short } from "./secrets";

/** What the server keeps beside the sealed credential, so that it never has to know omp's rules. Times in ms. */
export type Facts = {
	/** Whose the sign-in is, as the provider says: an email or an id. */
	who?: string | undefined;
	/** From here on the server renews before using it. */
	renew_at?: number | undefined;
	/** The sign-in ends then, renewed or not. */
	ends_at?: number | undefined;
};

const YEARS_50 = 50 * 365 * 86_400_000;

/** omp writes "never expires" as the last date there is; some old logins are in seconds. */
const expiry = (expires: number) => (expires > 0 && expires < 10_000_000_000 ? expires * 1000 : expires);

/** Whether omp can get a new access for it. */
const renewable = (provider: string, credential: AuthCredential) =>
	credential.type === "oauth" && !!credential.refresh && !!getProviderDefinition(provider)?.refreshToken;

/** omp makes up their account id at every sign-in: it says nothing of whose it is. */
const NAMELESS: Record<string, true> = { kiro: true };

export function facts(provider: string, credential: AuthCredential): Facts {
	if (credential.type === "api_key") return {};
	const expires = expiry(credential.expires);
	const ends = expires > 0 && expires < Date.now() + YEARS_50;
	const renews = renewable(provider, credential);
	return {
		who: credential.email ?? (NAMELESS[provider] ? undefined : credential.accountId),
		renew_at: renews && ends ? Math.round(expires - oauthRefreshSkewMs(provider)) : undefined,
		ends_at: credential.refreshExpires ?? (!renews && ends ? Math.round(expires) : undefined),
	};
}

/** What the provider said of this account while it served one request. */
export type Verdict = {
	/** It refused the access: the server renews, or marks the account lost. */
	rejected?: true;
	/** Its limit is reached until then, as omp's store holds it: a guess where the provider gave no hour. */
	limitedUntil?: number;
	/** When the window the provider refused at starts again, where it says so in a header of its own. */
	resetsAt?: number;
};

/** omp's credential storage holding this one account. It never renews: the server does, one at a time. */
export async function storageOf(
	provider: string,
	credential: AuthCredential,
	upstream: typeof fetch | undefined,
	verdict: Verdict,
) {
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
		refreshOAuthCredential: () => {
			verdict.rejected = true;
			return Promise.reject(new Error("the server renews this sign-in"));
		},
		...(upstream && { usageFetch: upstream }),
		copilotBillingProbe: false,
	});
	await storage.credentials.reload();
	// The server hands it over only while it holds: omp is not to think otherwise from its own clock.
	await storage.credentials.upsert(
		provider,
		credential.type === "oauth"
			? { ...credential, expires: Math.max(expiry(credential.expires), Date.now() + 3_600_000) }
			: credential,
	);
	const rotate = storage.limits.rotate.bind(storage.limits);
	storage.limits.rotate = async (name, session, options) => {
		const refused = status(options?.error);
		if (refused === 401) verdict.rejected = true;
		const rotation = await rotate(name, session, options);
		if (refused === 429) verdict.limitedUntil = rotation.retryAtMs ?? Date.now() + 60_000;
		return rotation;
	};
	// Only a stored account of this person ever pays: not a key from the environment or a file.
	const pick = storage.keys.getWithCredential.bind(storage.keys);
	storage.keys.getWithCredential = async (...args) => {
		const key = await pick(...args);
		return key?.credentialId === undefined ? undefined : key;
	};
	return storage;
}

export type Renewal =
	| ({ credential: AuthCredential } & Facts)
	/** The provider ended the sign-in: the person signs in again. */
	| { ended: string };

/** Throws when it did not work this time, and may another. */
export async function renew(provider: string, credential: AuthCredential, signal: AbortSignal): Promise<Renewal> {
	// Asked for an access that the provider refused, and omp has no way to get another: the person signs in again.
	if (credential.type !== "oauth" || !renewable(provider, credential)) return { ended: "the provider refused it" };
	try {
		const renewed = mergeRefreshedCredential(credential, await refreshProviderOAuthToken(provider, credential, signal));
		return { credential: renewed, ...facts(provider, renewed) };
	} catch (error) {
		if (isDefinitiveOAuthFailure(error)) return { ended: short(error) };
		throw error;
	}
}

const bundled = (provider: string) => (getBundledModels(provider as never) ?? []) as Model<Api>[];

/** Discovery is a call to the provider: what an account has is asked again after an hour. */
const DISCOVERY_LASTS = 3_600_000;
/** By account and by whose it is, so that an account connected again as somebody else starts afresh. */
const discovered = new Map<string, { at: number; models: Model<Api>[] }>();

/**
 * The models this account can use: omp's list, and what the provider says of this account where omp asks it.
 */
export async function modelsOf(
	account: string,
	provider: string,
	credential: AuthCredential,
	storage: AuthStorage,
	upstream: typeof fetch | undefined,
): Promise<Model<Api>[]> {
	const whose =
		credential.type === "api_key" ? credential.key : (credential.email ?? credential.accountId ?? credential.refresh);
	const key = `${account} ${provider} ${Bun.hash(whose)}`;
	for (const [old, { at }] of discovered) if (Date.now() - at >= DISCOVERY_LASTS) discovered.delete(old);
	const known = discovered.get(key);
	if (known) return known.models;
	const descriptor = PROVIDER_DESCRIPTORS.find((d) => d.providerId === provider);
	let models = bundled(provider);
	if (descriptor) {
		try {
			const apiKey = await storage.keys.get(provider);
			const baseUrl = models[0]?.baseUrl;
			const options = descriptor.createModelManagerOptions({
				...(apiKey && { apiKey }),
				...(baseUrl && { baseUrl }),
				...(upstream && { fetch: upstream }),
			});
			if (options.fetchDynamicModels) {
				const manager = createModelManager({ ...options, cacheDbPath: ":memory:" });
				const found = (await manager.refresh("online", AbortSignal.timeout(10_000))).models;
				if (found.length) models = found;
			}
		} catch (error) {
			// omp's own list is what there is.
			process.stderr.write(`the models of ${provider} were not discovered: ${short(error)}\n`);
		}
	}
	discovered.set(key, { at: Date.now(), models });
	return models;
}

export type Limit = {
	label: string;
	window?: string | undefined;
	used?: number | undefined;
	resets_at?: number | undefined;
};

/** What the plan has left, where the provider says so: nothing when it does not. */
export async function usageOf(
	provider: string,
	storage: AuthStorage,
): Promise<{ plan?: string | undefined; limits: Limit[] }> {
	const reports = (await storage.usage.reports({ signal: AbortSignal.timeout(15_000) })) ?? [];
	const mine = reports.filter((report) => report.provider === provider);
	return {
		plan: usageSubscriptionPlan(mine[0]),
		limits: mine.flatMap((report) =>
			report.limits.map((limit) => ({
				label: limit.label,
				window: limit.window?.label,
				used: resolveUsedFraction(limit),
				resets_at: limit.window?.resetsAt,
			})),
		),
	};
}
