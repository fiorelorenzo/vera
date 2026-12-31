/** Plays the person in front of the app for the checks: reads what a sign-in shows and asks, and does it. */
import { wayBack } from "./catch";
import type { SignIn, SignInState } from "./service";
import type { Question } from "./signin";
import type { StandIn } from "./standin";

/** What a sensible person types at a question of omp. */
function reply({ message, placeholder, allowEmpty }: Question, account: string): string {
	const words = message.toLowerCase();
	if (words.includes('"yes"')) return "yes";
	if (allowEmpty) return "";
	if (words.includes("email address")) return `${account}@example.com`;
	if (words.includes("sent to your email") || words.includes("authenticator")) return "123456";
	if (words.includes("enter 1, 2")) return "1";
	if (words.includes("start url")) return "https://studio-nord.awsapps.com/start";
	if (words === "enter region") return "us-east-1";
	if (words.includes("snowflake account")) return "studionord-main";
	if (words.includes("account id")) return "0".repeat(32);
	if (words.includes("gateway id")) return "default";
	return placeholder?.startsWith("ksk_") ? `ksk_${account}` : `key-${account}`;
}

export type Seen = { state: SignInState; shown: NonNullable<SignInState["show"]>[]; asked: Question[]; pasted: number };

/** Goes through a sign-in to its end. `answers` are typed first, at the first questions. */
export async function walk(signIn: SignIn, standIn: StandIn, account: string, answers: string[] = []): Promise<Seen> {
	const shown: Seen["shown"] = [];
	const asked: Question[] = [];
	let pasted = 0;
	let back: string | undefined;
	const typed = [...answers];
	while (signIn.state.status === "working") {
		const { show, ask, paste } = signIn.state;
		if (show && show.url !== shown.at(-1)?.url) {
			shown.push(show);
			if (wayBack(show.url)) back = await standIn.browse(show.url, account);
			else standIn.approve(`${show.url} ${show.instructions}`, account);
		} else if (ask) {
			asked.push(ask);
			signIn.answer(typed.shift() ?? reply(ask, account));
		} else if (paste && shown.length) {
			// The return address, or the code the provider's page shows.
			signIn.paste(back ?? `code-${account}`);
			pasted++;
		} else await signIn.changed();
	}
	return { state: await signIn.ended, shown, asked, pasted };
}
