/**
 * What keeps a token or a key out of every answer and every log line. A provider's words, and omp's about them, can
 * quote what they were sent.
 */
import type { AuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { setLogForwarder } from "@oh-my-pi/pi-utils/logger";

/** Nothing long and unbroken, as a token is, is passed on. */
export const redact = (text: string) => text.replace(/[\w.~+/=-]{32,}/g, "…");

/** An error as it may be shown: its first line, redacted and short. */
export const short = (error: unknown) =>
	redact((error instanceof Error ? error.message : String(error)).split("\n")[0]!).slice(0, 300);

/** Every secret in a credential: tokens, keys, and the parts of a key that holds several. */
export function secretsOf(credential: AuthCredential): string[] {
	const held = credential.type === "api_key" ? [credential.key] : [credential.access, credential.refresh];
	return held.flatMap((value) => {
		if (!value?.startsWith("{")) return value && value.length >= 6 ? [value] : [];
		const parts = Object.values(JSON.parse(value) as Record<string, unknown>);
		return parts.filter((part): part is string => typeof part === "string" && part.length >= 16);
	});
}

export function hide(text: string, secrets: Iterable<string>): string {
	for (const secret of secrets) text = text.replaceAll(secret, "[hidden]");
	// omp adds where it wrote a refused request, or that it could not: nothing of this machine is the caller's.
	return text.replace(/(\\n|\n)raw-http-request(-save-failed)?=[^"\\\n]*/g, "");
}

/** The secrets of the requests under way, for the log: a key can be shorter than what `redact` takes. */
export class InUse {
	#held = new Map<string, number>();

	add(secrets: string[]): () => void {
		for (const secret of secrets) this.#held.set(secret, (this.#held.get(secret) ?? 0) + 1);
		return () => {
			for (const secret of secrets) {
				const left = this.#held.get(secret)! - 1;
				if (left) this.#held.set(secret, left);
				else this.#held.delete(secret);
			}
		};
	}

	[Symbol.iterator]() {
		return this.#held.keys();
	}
}

/** omp's log records, to the standard error with every secret taken out. Nothing is written to a file. */
export function logClean(inUse: InUse): void {
	setLogForwarder({
		emit: ({ level, message, context, timestamp }) => {
			// omp says this of its own list of models, hundreds of lines at a time, and nothing can be done about it here.
			if (level === "debug" || message === "model discovery skipped a model that failed to build") return;
			const line = JSON.stringify({ timestamp, level, message, ...context });
			process.stderr.write(`${redact(hide(line, inUse))}\n`);
		},
		flush: () => {},
	});
}
