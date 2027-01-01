/** The sign-ins under way, each a process, and what each shows and waits for. */
import { rmSync } from "node:fs";
import type { AuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { type Facts, facts } from "./account";
import { cleanEnv, newHome } from "./home";
import type { Question, Said } from "./signin";

/** What the app shows and waits for while a person signs in, one shape for every provider. */
export type SignInState = {
	/** Grows at every change. */
	version: number;
	status: "working" | "connected" | "cancelled" | "failed";
	/** A page to open, with what the provider says about it, the code to type there, and where it sends back. */
	show?:
		| { url: string; instructions?: string | undefined; code?: string | undefined; returns_to?: string | undefined }
		| undefined;
	/** `secret` for an answer to type hidden. */
	ask?: (Question & { secret: boolean }) | undefined;
	/** The address the provider sends the browser to, or the code on its page, can be given. */
	paste: boolean;
	/** What was pasted did not belong to this sign-in. */
	rejected: boolean;
	progress?: string | undefined;
	error?: string | undefined;
	/** Once, with `connected`: what the server seals. */
	done?: ({ provider: string; credential: AuthCredential } & Facts) | undefined;
};

/** How the sign-in processes are started: another entry, and variables, only in tests. */
export type Spawn = { entry?: string; env?: Record<string, string>; door: string };

/** The server gives up after ten minutes; one left behind by a server that stopped goes too. */
const LONGEST = 11 * 60_000;

function shown(url: string, instructions: string | undefined): NonNullable<SignInState["show"]> {
	const back = URL.parse(url)?.searchParams.get("redirect_uri") ?? URL.parse(url)?.searchParams.get("callback_url");
	const host = back ? URL.parse(back)?.hostname : undefined;
	return {
		url,
		instructions,
		// omp says the code in its words.
		code: instructions?.match(/(?:enter|confirm) code:?\s+([\w-]{4,})/i)?.[1],
		returns_to: host === "localhost" || host === "127.0.0.1" ? back! : undefined,
	};
}

export class SignIn {
	state: SignInState = { version: 0, status: "working", paste: false, rejected: false };
	#process: Bun.Subprocess<"pipe", "pipe", "ignore">;
	#pasted = false;
	/** Ends when the process does. */
	readonly ended: Promise<void>;

	constructor(way: string, spawn: Spawn) {
		const home = newHome("signin");
		const child = Bun.spawn([process.execPath, spawn.entry ?? `${import.meta.dir}/signin-main.ts`, way], {
			cwd: home,
			env: cleanEnv(home, { ...spawn.env, VERA_DOOR: spawn.door }),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
		});
		this.#process = child;
		const expiry = setTimeout(() => this.cancel(), LONGEST);
		this.ended = (async () => {
			let rest = "";
			for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
				const lines = (rest + chunk).split("\n");
				rest = lines.pop()!;
				// omp's own code may print; only our lines are JSON objects.
				for (const line of lines) if (line.startsWith("{")) this.#hear(JSON.parse(line) as Said);
			}
			clearTimeout(expiry);
			await child.exited;
			this.#end({ status: "failed", error: "The sign-in stopped" });
			rmSync(home, { recursive: true, force: true });
		})();
	}

	#hear(said: Said): void {
		if (this.state.status !== "working") return;
		if ("show" in said) this.#set({ show: shown(said.show.url, said.show.instructions) });
		else if ("ask" in said)
			this.#set({ ask: { ...said.ask, secret: /key|token|secret|password|cookie/i.test(said.ask.message) } });
		// Asked again after a paste: omp did not take it.
		else if ("paste" in said) this.#set({ paste: true, rejected: this.#pasted });
		else if ("progress" in said) this.#set({ progress: said.progress });
		else if ("failed" in said) this.#end({ status: "failed", error: said.failed });
		else this.#end({ status: "connected", done: { ...said.done, ...facts(said.done.provider, said.done.credential) } });
	}

	#set(patch: Partial<SignInState>): void {
		this.state = { ...this.state, ...patch, version: this.state.version + 1 };
	}

	/** The first end wins; the process goes with it. */
	#end(end: Pick<SignInState, "status" | "error" | "done">): void {
		if (this.state.status !== "working") return;
		this.#set({ ...end, ask: undefined, paste: false });
		this.#process.kill();
	}

	#send(message: object): void {
		if (this.state.status !== "working") return;
		this.#process.stdin.write(`${JSON.stringify(message)}\n`);
		void this.#process.stdin.flush();
	}

	answer(value: string): void {
		this.#set({ ask: undefined });
		this.#send({ answer: value });
	}

	paste(value: string): void {
		this.#pasted = true;
		this.#set({ paste: false, rejected: false });
		this.#send({ paste: value });
	}

	cancel(): void {
		this.#end({ status: "cancelled" });
	}
}
