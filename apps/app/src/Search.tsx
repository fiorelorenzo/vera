import type { Agent, AgentId, ConversationId, Listing } from "@vera/client";
import { Dialog, Face, Field, Icon, List, Row, useWords, words } from "@vera/ui";
import { useState } from "react";
import type { SettingsPage } from "./route";
import look from "./Search.module.css";
import { useSettingsPages } from "./Settings";

const all = words({
	it: {
		search: "Cerca",
		what: "Conversazioni, lavori, impostazioni",
		chat: "Chat",
		job: "Lavoro",
		settings: "Impostazioni",
		none: "Nessun risultato.",
		more: "Altri {n}: scrivi un'altra parola.",
		found: "Risultati",
	},
	en: {
		search: "Search",
		what: "Conversations, jobs, settings",
		chat: "Chat",
		job: "Job",
		settings: "Settings",
		none: "Nothing found.",
		more: "{n} more: write another word.",
		found: "Results",
	},
});

/** More than this is not read: the person writes another word. */
const MOST = 20;

/** Without case and accents, as somebody types on a phone. */
const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase();

/** Search over what this device has: the agents' chats, the jobs and the pages of settings. */
export function Search({
	open,
	onClose,
	list,
	agents,
	onAgent,
	onTalk,
	onPage,
}: {
	open: boolean;
	onClose(): void;
	list: Listing;
	agents: readonly Agent[];
	onAgent(agent: AgentId): void;
	onTalk(conversation: ConversationId): void;
	onPage(page: SettingsPage): void;
}) {
	const say = useWords(all);
	return (
		// A section of its own: the title of the dialog is a header, which in the one of the app would be a second.
		<section>
			<Dialog open={open} onClose={onClose} title={say.search}>
				{/* Built when open, so that it starts empty and costs nothing closed. */}
				{open && <Results {...{ onClose, list, agents, onAgent, onTalk, onPage }} />}
			</Dialog>
		</section>
	);
}

function Results({ onClose, list, agents, onAgent, onTalk, onPage }: Omit<Parameters<typeof Search>[0], "open">) {
	const say = useWords(all);
	const pages = useSettingsPages();
	const [asked, setAsked] = useState("");
	const terms = plain(asked).split(/\s+/).filter(Boolean);
	const matches = (text: string) => {
		const held = plain(text);
		return terms.every((term) => held.includes(term));
	};
	const matched = [
		...agents
			.filter((agent) => matches(agent.name))
			.map((agent) => ({
				key: agent.id,
				title: agent.name,
				detail: say.chat,
				leading: <Face look={agent.look} size="small" />,
				go: () => onAgent(agent.id),
			})),
		// The newest first, as the list has them. A chat is found by its agent, above.
		...list.conversations
			.filter((talk) => !talk.chat && matches(talk.title))
			.map((talk) => {
				const agent = agents.find((one) => one.id === talk.agent) ?? talk.worker ?? undefined;
				return {
					key: talk.id,
					title: talk.title,
					detail: agent ? `${say.job}, ${agent.name}` : say.job,
					leading: agent ? <Face look={agent.look} size="small" /> : <Icon name="jobs" />,
					go: () => onTalk(talk.id),
				};
			}),
	];
	// Pages only once something is asked: they are not what is looked for first. Jobs never push them off.
	const settings = [
		...pages
			.filter((page) => terms.length && matches(`${page.name} ${page.more}`))
			.map((page) => ({
				key: page.id,
				title: page.name,
				detail: say.settings,
				leading: <Icon name={page.icon} />,
				go: () => onPage(page.id),
			})),
	];
	const found = [...matched.slice(0, MOST - settings.length), ...settings];
	const more = matched.length + settings.length - found.length;
	const choose = (to: () => void) => {
		onClose();
		to();
	};
	return (
		<form
			className={look.search}
			// The arrows go over the results, from the field and back to it.
			onKeyDown={(event) => {
				const by = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
				if (!by) return;
				const stops = [...event.currentTarget.querySelectorAll<HTMLElement>("input, li button")];
				const at = stops.indexOf(document.activeElement as HTMLElement);
				stops[Math.max(0, Math.min(stops.length - 1, at + by))]?.focus();
				event.preventDefault();
			}}
			// Enter opens the first.
			onSubmit={(event) => {
				event.preventDefault();
				if (terms.length && found[0]) choose(found[0].go);
			}}
		>
			<Field type="search" label={say.what} value={asked} onChange={setAsked} data-autofocus />
			{found.length ? (
				<List label={say.found}>
					{found.map(({ key, go, ...row }) => (
						<Row key={key} {...row} onOpen={() => choose(go)} />
					))}
				</List>
			) : (
				<p role="status">{say.none}</p>
			)}
			{more > 0 && <p role="status">{say.more.replace("{n}", String(more))}</p>}
		</form>
	);
}
