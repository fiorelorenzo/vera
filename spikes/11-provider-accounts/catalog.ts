/**
 * The list of providers the product shows, made from omp: what omp declares of each, and what each sign-in of omp
 * turns out to show and ask when it is run against the stand-ins. `bun main.ts table` writes `providers.md`.
 */
import { authPolicyFor, authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { wayBack } from "./catch";
import { type Seen, walk } from "./person";
import type { Accounts } from "./service";
import type { StandIn } from "./standin";

type Policy = ReturnType<typeof authProviders>[number];

const models = (id: string) => (getBundledModels(id as never) ?? []) as { baseUrl: string }[];

/** omp takes a key for it from the environment and has no sign-in: the service asks for the key itself. */
export function keyOnly(id: string): boolean {
	const policy = authPolicyFor(id);
	const url = models(id)[0]?.baseUrl;
	return !!policy && !policy.login && !(policy.env && "hook" in policy.env) && !policy.allowsMissingApiKey && !!url && !url.includes("{");
}

/** Why a provider is not an account a server can hold, from what omp declares. */
function notAnAccount(policy: Policy): string | undefined {
	if (policy.disabled) return `switched off by omp: ${policy.disabled}`;
	const login = policy.login;
	// omp's mark of a server without a key, and the two gateways one installs oneself.
	if (login?.kind === "api-key" && (login.emptyFallback !== undefined || login.instructions?.includes("localhost")))
		return "a server the person runs: it is set on their runner";
	if (login) return;
	if (policy.env && "hook" in policy.env) return "takes the cloud credentials of the machine, not a key";
	if (policy.allowsMissingApiKey) return "runs on the machine itself, no account";
	if (!keyOnly(policy.id)) return "needs an address of its own besides the key, and omp has no sign-in that asks it";
}

/** Kiro's first question is which of five ways to sign in. */
const WAYS: Record<string, string[][]> = { kiro: [["1"], ["2"], ["3"], ["4"], ["5"]] };

export type Probe = { policy: Policy; runs: Seen[]; randomPort: boolean };

/** Every sign-in omp has, run to its end, eight at a time. */
export async function probe(accounts: Accounts, standIn: StandIn): Promise<Probe[]> {
	const policies = authProviders().filter(p => p.login && !p.disabled);
	const probes: Probe[] = [];
	let next = 0;
	await Promise.all(
		Array.from({ length: 8 }, async () => {
			for (let at = next++; at < policies.length; at = next++) {
				const policy = policies[at]!;
				const runs: Seen[] = [];
				for (const answers of WAYS[policy.id] ?? [[]]) {
					const signIn = accounts.signIn("probe", policy.id, { timeoutMs: 60_000 });
					runs.push(await walk(signIn, standIn, "sara", answers));
				}
				// A flow omp writes by hand may listen on a port picked each time: a second start tells.
				let randomPort = false;
				const first = runs[0]!.shown[0];
				const port = first && wayBack(first.url)?.port;
				if (policy.login!.kind === "custom" && port) {
					const again = accounts.signIn("probe", policy.id);
					const state = await again.until(s => s.show || s.ask);
					if (state.ask) again.answer("studionord-main");
					const { show } = await again.until(s => s.show);
					randomPort = wayBack(show!.url)!.port !== port;
					again.cancel();
				}
				probes[at] = { policy, runs, randomPort };
			}
		}),
	);
	return probes;
}

/** How the person gets through, read from what the run showed and asked. */
function ways({ policy, runs, randomPort }: Probe): string {
	const found = new Set<string>();
	for (const { shown, asked, pasted } of runs) {
		for (const { url, instructions } of shown) {
			const back = wayBack(url);
			if (back?.hostname === "localhost" || back?.hostname === "127.0.0.1")
				found.add(`return to localhost${randomPort ? ", port picked each time" : `:${back.port}`}`);
			else if (back) found.add(`return to a ${back.protocol}// link`);
			else if (`${url} ${instructions}`.includes("VERA-")) found.add("device code");
			else if (pasted) found.add("code copied from the page");
			else if (policy.login!.kind === "api-key" || asked.length) continue;
			else found.add("approval on the provider's page");
		}
		if (asked.some(q => /\b(api key|token|key)\b/i.test(q.message))) found.add("API key");
		else if (asked.some(q => q.message.includes("code sent"))) found.add("code by email");
	}
	return [...found].join("; ") || "asks nothing: reads the machine";
}

/** What the person is asked to type, in omp's words. */
const typed = ({ runs }: Probe) =>
	[
		...new Set(
			runs.flatMap(run =>
				run.asked.map(q => (q.message.includes('"yes"') ? "yes, to a warning about the account" : q.message.split(/[:(—?\n]|\.\s/)[0]!.trim())),
			),
		),
	].join("; ");

/** omp says it of two providers; for the rest the name or the kind of sign-in is all there is. */
function subscription(policy: Policy, runs: Seen[], account: boolean): string {
	if (policy.loginSubscription) return "yes (omp says so)";
	if (/plan|subscription|coding|pro\b|copilot/i.test(policy.name)) return "yes (by its name)";
	return account && runs.length ? "not said: an account" : "not said: a key";
}

export async function table(accounts: Accounts, standIn: StandIn): Promise<{ markdown: string; probes: Probe[] }> {
	const probes = await probe(accounts, standIn);
	const kept = await accounts.list("probe");
	const rows = authProviders().map(policy => {
		const run = probes.find(p => p.policy === policy);
		const account = kept.some(a => a.provider === (policy.storeAs ?? policy.id) && a.kind === "sign-in");
		const signIn = run ? ways(run) : keyOnly(policy.id) ? "API key, no sign-in in omp" : "none";
		const failed = run?.runs.find(r => r.state.status !== "connected");
		let product = notAnAccount(policy);
		if (!product) {
			// The first two sentences of omp's own refusal.
			product = failed ? `no: ${failed.state.error!.split(/(?<=\.) /).slice(0, 2).join(" ")}` : "yes";
			if (!failed && run?.runs.some(r => r.shown.some(s => wayBack(s.url)?.protocol.match(/^(?!https?:)/))))
				product = "by pasting only: the return is a link of another program";
			if (!failed && !models(policy.storeAs ?? policy.id).length) product += " (models to be discovered)";
		} else product = `no: ${product}`;
		const needs = run ? typed(run) : "";
		const paid = run || keyOnly(policy.id) ? subscription(policy, run?.runs ?? [], account) : "";
		return `|\`${policy.id}\`|${policy.name}|${signIn}|${paid}|${needs}|${product}|`;
	});
	const markdown = `# Every provider of omp

Made by \`bun main.ts table\` from omp's own rules and from running each of its sign-ins against the stand-ins. Do not edit.

|Id|Name|Sign-in|Subscription|The person types|In the product|
|---|---|---|---|---|---|
${rows.join("\n")}
`;
	return { markdown, probes };
}
