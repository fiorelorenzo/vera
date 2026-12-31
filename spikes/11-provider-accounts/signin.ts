/**
 * One sign-in, in a process of its own, with a throwaway home: omp's code keeps things per machine (a device id,
 * the address of who has to consent again) that must not pass from one person to the next, some of its flows do
 * not stop when asked to, and one runs another program. Killing the process is the cancel that always works.
 *
 * Argument: the provider. Talks in JSON lines: it says what to show and what it waits for, it is given
 * `{"answer": "..."}` or `{"paste": "..."}`, and ends with the credential or with why not.
 */
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { DeclarativeOAuthCodeFlow, resolveCallbackOptions } from "@oh-my-pi/pi-ai/registry/engine/oauth-code";
import { assertProviderEnabled, loginRiskWarning } from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthController, OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry/registry";
import { setLogForwarder } from "@oh-my-pi/pi-utils/logger";
import { short } from "./redact";
import { reroute } from "./standin";

export type Question = { message: string; placeholder?: string; allowEmpty?: boolean };
export type Said =
	| { show: { url: string; instructions?: string } }
	| { ask: Question }
	| { paste: true }
	| { progress: string }
	| { done: { provider: string; credential: ({ type: "oauth" } & OAuthCredentials) | { type: "api_key"; key: string; source: "login" } } }
	| { failed: string };

if (import.meta.main) await run(process.argv[2]!);

async function run(provider: string): Promise<void> {
	// omp would log to a file as it is, and the file would stay if the service were killed.
	setLogForwarder({ emit: () => {}, flush: () => {} });
	// Set only by the checks: the stand-in instead of the providers.
	if (process.env.STANDIN) reroute(process.env.STANDIN);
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

	const controller: OAuthController = {
		onAuth: info => say({ show: { url: info.url, instructions: info.instructions } }),
		onProgress: progress => say({ progress }),
		onPrompt: prompt => {
			const { promise, resolve } = Promise.withResolvers<string>();
			waiting.answer = resolve;
			say({ ask: { message: prompt.message, placeholder: prompt.placeholder, allowEmpty: prompt.allowEmpty } });
			return promise;
		},
		onManualCodeInput: () => {
			const { promise, resolve } = Promise.withResolvers<string>();
			waiting.paste = resolve;
			say({ paste: true });
			return promise;
		},
		fetch: globalThis.fetch,
	};

	try {
		const definition = getProviderDefinition(provider);
		const policy = authPolicyFor(provider);
		if (!definition?.login || !policy?.login) throw new Error(`omp has no sign-in for ${provider}`);
		assertProviderEnabled(provider);
		const warning = loginRiskWarning(provider);
		if (warning && (await controller.onPrompt!({ message: `${warning}\n\nType "yes" to accept the risk.` })) !== "yes")
			throw new Error("The risk was not accepted");

		let result: OAuthCredentials | string;
		const rule = policy.login;
		if (rule.kind === "oauth-code") {
			// omp would listen for the return on this machine, but the person's browser is on another one: the app
			// gets the address there and hands it over. Not listening also means two people never fight for a port.
			const options = await resolveCallbackOptions(rule.callback, provider);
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
			result = await definition.login(controller);
		}
		if (result === "") throw new Error("No key was given");
		say({
			done: {
				provider: definition.storeCredentialsAs ?? provider,
				credential:
					typeof result === "string"
						? { type: "api_key", key: result, source: "login" }
						: { type: "oauth", ...result, authorizedAt: Date.now() },
			},
		});
		process.exit(0);
	} catch (error) {
		say({ failed: short(error) });
		process.exit(0);
	}
}
