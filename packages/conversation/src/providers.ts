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
	},
	en: {
		at: (time: string) => `Restarts at ${time}`,
		on: (day: string) => `Restarts ${day}`,
	},
});

/** When a plan answers again: the hour when it is today, and otherwise the day. */
export function useRestarts(): (at: number) => string {
	const say = useWords(all);
	const format = useFormats();
	return (at) =>
		new Date(at).toDateString() === new Date().toDateString() ? say.at(format.time(at)) : say.on(format.weekday(at));
}
