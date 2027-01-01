/** Plays the person in front of the app: reads what a sign-in shows and asks, and does it. */
import type { Question } from "../src/signin";

/** What a sensible person types at a question of omp. */
export function reply({ message, placeholder, allowEmpty }: Question, account: string): string {
	const words = message.toLowerCase();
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
