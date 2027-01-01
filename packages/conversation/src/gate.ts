/* Whether a yes may be given: only to a call whose whole was on the screen. Kept apart so that it can be tried in any
   order of things. */

/** The SHA-256 of a text, in hexadecimal, as the server names the whole of a call. */
export async function sha256(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type Held =
	/** Part of the call is not here, and can be asked for. */
	| "cut"
	/** Nothing holds the whole: it can only be refused. */
	| "never"
	/** The whole is here and its end has not been on the screen. */
	| "unseen";

/**
 * Why a yes is not possible, nothing when it is. `cut` is the mark of the request, `whole` what was opened and matched
 * it, `seen` the text whose end has been on the screen.
 */
export function held(input: string, cut: string | null, whole: string | undefined, seen: string | undefined) {
	if (cut === "") return "never" satisfies Held;
	if (cut !== null && whole === undefined) return "cut" satisfies Held;
	if (seen !== (whole ?? input)) return "unseen" satisfies Held;
	return undefined;
}

/**
 * The call with a line and an indent before each member, and every character of it kept: nothing is read and written
 * again, which could turn an escaped hidden character back into a hidden one.
 */
export function indented(json: string): string {
	let out = "";
	let depth = 0;
	let inString = false;
	const line = () => `\n${"  ".repeat(depth)}`;
	for (let i = 0; i < json.length; i++) {
		const character = json[i] as string;
		if (inString) {
			out += character;
			if (character === "\\") out += json[++i] ?? "";
			else if (character === '"') inString = false;
		} else if (character === '"') {
			inString = true;
			out += character;
		} else if (character === "{" || character === "[") {
			const next = json[i + 1];
			if (next === "}" || next === "]") {
				out += character + next;
				i++;
			} else {
				depth++;
				out += character + line();
			}
		} else if (character === "}" || character === "]") {
			depth = Math.max(0, depth - 1);
			out += line() + character;
		} else if (character === ",") out += character + line();
		else if (character === ":") out += ": ";
		else out += character;
	}
	return out;
}
