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
import type { OAuthController, OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry/registry";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { setLogForwarder } from "@oh-my-pi/pi-utils/logger";
import { keyOnly } from "./providers";
import { short } from "./secrets";

export type Question = { message: string; placeholder?: string | undefined; allowEmpty?: boolean | undefined };
export type Said =
	| { show: { url: string; instructions?: string | undefined } }
	| { ask: Question }
	| { paste: true }
	| { progress: string }
	| { done: { provider: string; credential: AuthCredential } }
	| { failed: string };

export async function signIn(way: string): Promise<void> {
	// omp would log to a file as it is, and the file would stay if the service were killed.
	setLogForwarder({ emit: () => {}, flush: () => {} });
	const say = (message: Said) => process.stdout.write(`${JSON.stringify(message)}\n`);
	const waiting: { answer?: (value: string) => void; paste?: (value: string) => void } = {};
	void (async () => {
		let rest = "";
		for await (const chunk of Bun.stdin.stream().pipeThrough(new TextDecoderStream())) {
			const lines = (rest + chunk).split("\n");
			rest = lines.pop()!;
			for (const line of lines) {
				const message = JSON.parse(line) as { answer: string } | { paste: string };
				if ("answer" in message) waiting.answer?.(message.answer);
				else waiting.paste?.(message.paste);
			}
		}
		// The service is gone: nothing left to sign in to.
		process.exit(1);
	})();

	const ask = (message: Question) => {
		const { promise, resolve } = Promise.withResolvers<string>();
		waiting.answer = resolve;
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
		const definition = getProviderDefinition(way);
		const policy = authPolicyFor(way);
		assertProviderEnabled(way);
		let result: OAuthCredentials | string;
		const rule = policy?.login;
		if (!rule) {
			if (!keyOnly(way)) throw new Error(`omp has no sign-in for ${way}`);
			result = (await ask({ message: `Paste your ${policy!.name} API key` })).trim();
		} else if (rule.kind === "oauth-code") {
			// omp would listen for the return on this machine, but the person's browser is on another one: the app
			// gets the address there and hands it over. Not listening also means two people never fight for a port.
			const options = await resolveCallbackOptions(rule.callback, way);
			const flow = new DeclarativeOAuthCodeFlow(controller, rule, policy, {
				...options,
				manualInputOnly: true,
				nativeScheme: false,
				// omp waits five minutes; a person on a phone, copying an address, needs more.
				timeoutMs: 10 * 60_000,
			});
			const credentials = await flow.login();
			result = policy.result === "api-key" ? credentials.access : credentials;
		} else {
			if (!definition?.login) throw new Error(`omp has no sign-in for ${way}`);
			result = await definition.login(controller);
		}
		if (result === "") throw new Error("No key was given");
		say({
			done: {
				provider: definition?.storeCredentialsAs ?? way,
				credential:
					typeof result === "string"
						? { type: "api_key", key: result, source: "login" }
						: { type: "oauth", ...result, authorizedAt: Date.now() },
			},
		});
	} catch (error) {
		say({ failed: short(error) });
	}
	process.exit(0);
}

if (import.meta.main) await signIn(process.argv[2]!);
