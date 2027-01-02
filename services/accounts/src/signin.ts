/**
 * One sign-in, in a process of its own with a throwaway home: omp's code keeps things per machine (a device id, the
 * address of who has to consent again) that must not pass from one person to the next, some of its flows do not stop
 * when asked to, and one runs another program. Killing the process is the cancel that always works.
 *
 * Argument: the sign-in of omp. Talks in JSON lines: it says what to show and what it waits for, it is given
 * `{"answer": "..."}` or `{"paste": "..."}`, and ends with the credential or with why not.
 */
import type { AuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { DeclarativeOAuthCodeFlow, resolveCallbackOptions } from "@oh-my-pi/pi-ai/registry/engine/oauth-code";
import { assertProviderEnabled } from "@oh-my-pi/pi-ai/registry/oauth";
import { parseCallbackInput } from "@oh-my-pi/pi-ai/registry/oauth/callback-server";
import type { OAuthController, OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry/registry";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { setLogForwarder } from "@oh-my-pi/pi-utils/logger";
import { keyOnly, SETTLED, signInOf } from "./providers";
import { hide, short } from "./secrets";

export type Question = { message: string; placeholder?: string | undefined; allowEmpty?: boolean | undefined };
export type Said =
	| { show: { url: string; instructions?: string | undefined } }
	| { ask: Question }
	| { paste: true }
	| { progress: string }
	| { done: { provider: string; credential: AuthCredential } }
	| { failed: string };

const NOT_YET = "A custom or Enterprise address is not supported yet.";

/**
 * Whether an answer says where the requests go, which would send this server wherever the person says. The door keeps
 * it off private networks; this keeps it to the addresses omp knows, until one of a person's own is decided on.
 */
function namesAnAddress({ message }: Question, answer: string): boolean {
	const typed = answer.trim();
	// A key that holds several things can be written as a small document, an address among them.
	if (typed.startsWith("{")) return true;
	if (!typed) return false;
	if (message.includes("Enterprise URL")) return true;
	// Alibaba's two plans and Otari offer their regions by number, then one of the person's own.
	if (message.includes("3=Custom")) return typed === "3";
	// Kiro's start address is called as it is typed; omp checks the region that goes with it itself.
	if (message === "Enter Start URL") return !/^https:\/\/[a-z0-9-]+\.awsapps\.com(\/|$)/i.test(typed);
	return false;
}

export async function signIn(way: string): Promise<void> {
	// omp would log to a file as it is, and the file would stay if the service were killed.
	setLogForwarder({ emit: () => {}, flush: () => {} });
	const say = (message: Said) => process.stdout.write(`${JSON.stringify(message)}\n`);
	const waiting: { answer?: (value: string) => void; paste?: (value: string) => void } = {};
	/** What the person typed, and the code inside a pasted address: a provider's words of error may quote it. */
	const typed: string[] = [];
	void (async () => {
		let rest = "";
		for await (const chunk of Bun.stdin.stream().pipeThrough(new TextDecoderStream())) {
			const lines = (rest + chunk).split("\n");
			rest = lines.pop()!;
			for (const line of lines) {
				const message = JSON.parse(line) as { answer: string } | { paste: string };
				const given = "answer" in message ? message.answer : message.paste;
				const inside = "paste" in message ? parseCallbackInput(given).code : undefined;
				// A digit that picks from a list is no secret, and hiding it would mangle the sentence.
				typed.push(...[given.trim(), inside ?? ""].filter((value) => value.length >= 6));
				if ("answer" in message) waiting.answer?.(message.answer);
				else waiting.paste?.(message.paste);
			}
		}
		// The service is gone: nothing left to sign in to.
		process.exit(1);
	})();

	const ask = (message: Question) => {
		const settled = SETTLED[way];
		if (settled?.asks.test(message.message)) return Promise.resolve(settled.answer);
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		waiting.answer = (answer) => (namesAnAddress(message, answer) ? reject(new Error(NOT_YET)) : resolve(answer));
		say({ ask: message });
		return promise;
	};
	const controller: OAuthController = {
		onAuth: (info) => say({ show: { url: info.url, instructions: info.instructions } }),
		onProgress: (progress) => say({ progress }),
		onPrompt: ({ message, placeholder, allowEmpty }) => ask({ message, placeholder, allowEmpty }),
		onManualCodeInput: () => {
			const { promise, resolve } = Promise.withResolvers<string>();
			waiting.paste = resolve;
			say({ paste: true });
			return promise;
		},
		fetch: globalThis.fetch,
	};

	try {
		const id = signInOf(way);
		const definition = getProviderDefinition(id);
		const policy = authPolicyFor(id);
		assertProviderEnabled(id);
		let result: OAuthCredentials | string;
		const rule = policy?.login;
		if (!rule) {
			if (!keyOnly(id)) throw new Error(`omp has no sign-in for ${id}`);
			result = (await ask({ message: `Paste your ${policy!.name} API key` })).trim();
		} else if (rule.kind === "oauth-code") {
			// omp would listen for the return on this machine, but the person's browser is on another one: the app
			// gets the address there and hands it over. Not listening also means two people never fight for a port.
			const options = await resolveCallbackOptions(rule.callback, id);
			// PKCE ties a code to the sign-in that asked for it. Without it only the state does, so what is pasted
			// has to carry it: omp takes a bare code, which could be one of somebody else's sign-in. Z.AI's, as of
			// omp 19.9.1, and a test names any other.
			const paste = controller.onManualCodeInput!;
			const bound: OAuthController = rule.pkce
				? controller
				: {
						...controller,
						onManualCodeInput: async () => {
							const pasted = await paste();
							// Nothing makes omp say it was not taken, and ask again; it checks the state itself.
							return parseCallbackInput(pasted).state ? pasted : "";
						},
					};
			const flow = new DeclarativeOAuthCodeFlow(bound, rule, policy, {
				...options,
				manualInputOnly: true,
				nativeScheme: false,
				// omp waits five minutes; a person on a phone, copying an address, needs more.
				timeoutMs: 10 * 60_000,
			});
			const credentials = await flow.login();
			result = policy.result === "api-key" ? credentials.access : credentials;
		} else {
			if (!definition?.login) throw new Error(`omp has no sign-in for ${id}`);
			result = await definition.login(controller);
		}
		if (result === "") throw new Error("No key was given");
		say({
			done: {
				provider: definition?.storeCredentialsAs ?? id,
				credential:
					typeof result === "string"
						? { type: "api_key", key: result, source: "login" }
						: { type: "oauth", ...result, authorizedAt: Date.now() },
			},
		});
	} catch (error) {
		// Before it is cut short, which could leave half of one standing.
		const words = error instanceof Error ? error.message : String(error);
		say({ failed: short(hide(words, typed)) });
	}
	process.exit(0);
}
