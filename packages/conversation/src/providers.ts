import { useFormats, useWords, words } from "@vera/ui";

/** The providers the prototype names shortly, in the order its page offers them. */
export const FIRST = [
	{ provider: "anthropic", name: "Claude" },
	{ provider: "openai-codex", name: "ChatGPT" },
	{ provider: "google-ai-ultra", name: "Gemini" },
	{ provider: "github-copilot", name: "Copilot" },
];

/** What a provider is called where one line is read: its own short name, where the prototype has one. */
export const called = (provider: string, name: string) =>
	FIRST.find((first) => first.provider === provider)?.name ?? name;

const all = words({
	it: {
		at: (time: string) => `Riparte alle ${time}`,
		on: (day: string) => `Riparte ${day}`,
		byItselfAt: (time: string) => `Riparte da solo alle ${time}`,
		byItselfOn: (day: string) => `Riparte da solo ${day}`,
	},
	en: {
		at: (time: string) => `Restarts at ${time}`,
		on: (day: string) => `Restarts ${day}`,
		byItselfAt: (time: string) => `Restarts by itself at ${time}`,
		byItselfOn: (day: string) => `Restarts by itself ${day}`,
	},
});

/** When a plan answers again: the hour when it is today, and otherwise the day. With `byItself`, said of a job that
 * is waiting for it. */
export function useRestarts(): (at: number, byItself?: boolean) => string {
	const say = useWords(all);
	const format = useFormats();
	return (at, byItself) =>
		new Date(at).toDateString() === new Date().toDateString()
			? say[byItself ? "byItselfAt" : "at"](format.time(at))
			: say[byItself ? "byItselfOn" : "on"](format.weekday(at));
}
