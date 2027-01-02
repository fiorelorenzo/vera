import {
	type Account,
	type Agent,
	type AgentId,
	type ConversationId,
	chat,
	type JobFolder,
	type Limits,
	type Space,
	type SpaceId,
	say as send,
	setFolder,
} from "@vera/client";
import { Face, Segmented, useWords, words } from "@vera/ui";
import { useEffect, useState, useSyncExternalStore } from "react";
import { begin } from "./actions";
import { Composer } from "./Composer";
import type { Drafts } from "./drafts";
import { FolderButton, FolderChip, type Folders } from "./Folder";
import { folderChoices, same } from "./folders";
import { CodesReminder } from "./Recovery";
import look from "./Start.module.css";

const all = words({
	it: {
		ask: "Cosa posso fare per te?",
		write: "Scrivi a",
		job: "Che lavoro vuoi dare?",
		where: "In quale spazio",
		personal: "Personale",
		never: "Per iniziare una conversazione serve collegarsi al server almeno una volta.",
		who: "Con quale agente",
	},
	en: {
		ask: "What can I do for you?",
		write: "Write to",
		job: "Which job do you want to give?",
		where: "In which space",
		personal: "Personal",
		never: "To start a conversation, connect to the server once first.",
		who: "With which agent",
	},
});

/** Who the words in the start field were written for, kept beside them. */
const FOR = "vera.start-for";

/**
 * The field where something is begun, with the first thing written. It is there at once, connected or not. `job` starts
 * a job; otherwise the words go to the chat with the agent, which they start when there is none. With no agent at all
 * they start a conversation among people.
 */
export function Start({
	spaces,
	agents,
	fixed,
	job = false,
	origin,
	folders,
	me,
	drafts,
	limits,
	focus,
	onStarted,
}: {
	spaces: readonly Space[];
	agents: readonly Agent[];
	/** The one written to, where the screen is theirs: nothing to choose. */
	fixed?: Agent | undefined;
	job?: boolean;
	/** The chat the job was asked from. */
	origin?: ConversationId | undefined;
	/** The folders the person can choose to have the work done in. */
	folders?: Folders | undefined;
	/** Who is signed in, on Today, where what they should keep is said. */
	me?: Account | undefined;
	drafts: Drafts;
	limits: Limits;
	focus: boolean;
	onStarted(conversation: ConversationId, agent: AgentId | undefined): void;
}) {
	const say = useWords(all);
	const [chosen, setChosen] = useState<SpaceId>();
	const [who, setWho] = useState<AgentId>();
	// One field for every place that starts something: words written for one agent stay theirs, and on show, wherever
	// the field is seen next.
	const text = useSyncExternalStore(drafts.subscribe, () => drafts.read(null));
	const [owner, setOwner] = useState(() => (drafts.read(null) ? localStorage.getItem(FOR) : null));
	const own = spaces.find((s) => s.kind === "personal") ?? spaces[0];
	// A job goes where the person chooses, and until they do where the one the words are for works. A chat is where
	// its agent is: the agent's space, or one's own.
	const spoken = agents.find((one) => one.id === owner)?.space;
	const picked = spaces.find((s) => s.id === (fixed?.space ?? chosen ?? spoken)) ?? own;
	// One's own agents, and those of the space the job is in.
	const usable = job ? agents.filter((one) => one.space === null || one.space === picked?.id) : agents;
	const meant = fixed ?? usable.find((one) => one.id === who) ?? usable[0];
	if (!text && owner) setOwner(null);
	if (text && !owner && meant) setOwner(meant.id);
	useEffect(() => {
		if (owner) localStorage.setItem(FOR, owner);
	}, [owner]);
	const agent = usable.find((one) => one.id === owner) ?? meant;
	const space = job || !agent?.space ? picked : spaces.find((s) => s.id === agent.space);
	const placed = job || !agent;
	// Words to an agent go to its chat, which may have a folder already, chosen before.
	const chatted = job ? undefined : folders?.jobs.find((one) => one.yours && one.chat && one.agent === agent?.id);
	const on = chatted?.computer?.id;
	const choices =
		folders && agent ? folderChoices(folders.computers, folders.here.local, folders.jobs, agent.id, on) : [];
	// A choice is for the words being written, and for the agent it was made with: none is taken again by itself.
	const [wanted, setWanted] = useState<{ agent: AgentId; folder: JobFolder }>();
	const pending = wanted && wanted.agent === agent?.id ? wanted.folder : undefined;
	const chosenFolder = pending ?? chatted?.folder ?? undefined;
	const choice = choices.find((one) => same(chosenFolder, one));
	return (
		<div className={look.foot}>
			{me && <CodesReminder key={me.id} me={me} />}
			{!space && <p className={look.never}>{say.never}</p>}
			{placed && !fixed?.space && spaces.length > 1 && (
				<Segmented
					label={say.where}
					options={spaces.map((s) => ({ value: s.id, label: s.kind === "personal" ? say.personal : s.name }))}
					value={space?.id}
					onChange={setChosen}
				/>
			)}
			{(!fixed || fixed.id !== agent?.id) && usable.length > 1 && (
				<Segmented
					label={say.who}
					options={usable.map((one) => ({
						value: one.id,
						label: one.name,
						icon: <Face look={one.look} size="small" />,
					}))}
					value={agent?.id}
					onChange={(id) => {
						setWho(id);
						setOwner(text ? id : null);
					}}
				/>
			)}
			{chosenFolder && (
				<FolderChip
					path={chosenFolder.path}
					copy={choice?.copy}
					computer={new Set(choices.map((one) => one.computer)).size > 1 ? choice?.on : undefined}
					onRemove={() => {
						setWanted(undefined);
						if (!pending && chatted) void setFolder(chatted.id, null);
					}}
				/>
			)}
			<Composer
				drafts={drafts}
				field={null}
				limits={limits}
				placeholder={job ? say.job : fixed ? `${say.write} ${fixed.name}` : say.ask}
				disabled={!space}
				focus={focus}
				reader={agent && { agent: agent.id, name: agent.name, chat: !job }}
				before={
					folders &&
					agent && (
						<FolderButton
							folders={folders}
							choices={choices}
							chosen={chosenFolder}
							choose={(folder) => setWanted({ agent: agent.id, folder })}
							on={on}
						/>
					)
				}
				onSend={async (text, files) => {
					if (!space) throw new Error("there is no space to start in");
					let conversation: ConversationId;
					if (!job && agent) {
						conversation = await chat(agent.id);
						if (pending) await setFolder(conversation, pending);
						await send(conversation, text, null);
					} else {
						// A job comes from the chat it was asked from only if it goes to that chat's agent.
						const from = agent && agent.id === fixed?.id ? origin : undefined;
						const named = files[0]?.name;
						conversation = await begin(drafts, space.id, limits.title, text, agent?.id, from, pending, named);
					}
					setWanted(undefined);
					onStarted(conversation, agent?.id);
				}}
			/>
		</div>
	);
}
