import {
	type AgentId,
	type Computer,
	type FolderLook,
	type JobFolder,
	type Listed,
	pickFolder,
	shareFolder,
} from "@vera/client";
import {
	announce,
	Button,
	Dialog,
	Icon,
	LanguageContext,
	Menu,
	type MenuItem,
	Notice,
	useWords,
	words,
} from "@vera/ui";
import { useContext, useState } from "react";
import look from "./FolderLine.module.css";
import { failureOf, failures } from "./failures";
import { type Choice, folderChoices, named, same } from "./folders";
import type { ThisComputerState } from "./ThisComputer";

const all = words({
	it: {
		where: "Cartella del lavoro",
		copy: "In una copia, torna come commit",
		direct: "Scrive direttamente qui",
		new: "Nuova cartella",
		share: "Condividi cartella",
		yes: "Condividi",
		no: "Annulla",
		repository: "È un progetto git: gli agenti lavorano su una copia, che torna come commit.",
		project: "È dentro il progetto git",
		whole:
			"Gli agenti lavorano su una copia di tutto il progetto, con tutta la sua storia, partendo da questa cartella. Torna come commit.",
		plain: "Gli agenti scrivono direttamente in questa cartella.",
		keys: "Contiene chiavi o password: gli agenti potranno leggerle.",
		inside: "È dentro una cartella già condivisa:",
		network: "È su un disco di rete: può essere lento o non esserci.",
		shared: "Cartella condivisa.",
	},
	en: {
		where: "Folder of the job",
		copy: "In a copy, comes back as commits",
		direct: "Writes directly here",
		new: "New folder",
		share: "Share a folder",
		yes: "Share",
		no: "Cancel",
		repository: "It is a git project: agents work on a copy, which comes back as commits.",
		project: "It is inside the git project",
		whole:
			"Agents work on a copy of the whole project, with all its history, starting in this folder. It comes back as commits.",
		plain: "Agents write directly in this folder.",
		keys: "It holds keys or passwords: agents will be able to read them.",
		inside: "It is inside a folder that is shared already:",
		network: "It is on a network disk: it can be slow, or not be there.",
		shared: "Folder shared.",
	},
});

/** What this screen needs to say where a job works. */
export type Folders = {
	computers: readonly Computer[];
	/** The person's jobs, for the folders used lately. */
	jobs: readonly Listed[];
	here: ThisComputerState;
};

/** The folder a job of `agent` would work in, and the choosing of another: nothing with no computer to work on. */
export function useFolder(folders: Folders | undefined, agent: AgentId | undefined) {
	const [chosen, setChosen] = useState<{ agent: AgentId | undefined; folder: JobFolder }>();
	const { choices, proposed } = folders
		? folderChoices(folders.computers, folders.here.local, folders.jobs, agent)
		: { choices: [], proposed: undefined };
	// A choice is for the agent it was made with: another is proposed its own.
	const picked = chosen?.agent === agent ? chosen?.folder : undefined;
	const folder = choices.find((choice) => same(picked, choice)) ?? proposed;
	return {
		choices,
		folder,
		choose: (folder: JobFolder) => setChosen({ agent, folder }),
	};
}

/**
 * The folder shown by the field of a new job, which can be changed: those used lately, those computers share and, on
 * the computer's own app, a new one from the system's picker, shared only by a yes there.
 */
export function FolderLine({
	folders,
	choices,
	folder,
	choose,
}: {
	folders: Folders;
	choices: readonly Choice[];
	folder: Choice;
	choose(folder: JobFolder): void;
}) {
	const say = useWords(all);
	const said = useWords(failures);
	const language = useContext(LanguageContext);
	const [asked, setAsked] = useState<FolderLook>();
	const [busy, setBusy] = useState(false);
	const [refused, setRefused] = useState<string>();
	const here = folders.here.local?.id;
	const several = new Set(choices.map((choice) => choice.computer)).size > 1;

	const why = (error: unknown) => (typeof error === "string" && error ? error : said[failureOf(error)]);
	const pick = async () => {
		setRefused(undefined);
		try {
			const found = await pickFolder(language);
			if (found) setAsked(found);
		} catch (error) {
			setRefused(why(error));
		}
	};
	const share = async (look: FolderLook) => {
		if (!here) return;
		setBusy(true);
		try {
			await shareFolder(language);
			await folders.here.readLocal();
			choose({ computer: here, path: look.path });
			announce(say.shared);
		} catch (error) {
			setRefused(why(error));
		}
		setBusy(false);
		setAsked(undefined);
	};

	const items: MenuItem[] = choices.map((choice) => ({
		id: `${choice.computer} ${choice.path}`,
		label: named(choice.path),
		detail: several ? `${choice.on} · ${choice.path}` : choice.path,
		art: <Icon name="folder" />,
		checked: same(folder, choice),
		onSelect: () => choose(choice),
	}));
	if (here) items.push({ id: "new", label: say.new, art: <Icon name="plus" />, onSelect: pick });

	return (
		<div className={look.folder}>
			<Menu
				label={say.where}
				up
				items={items}
				trigger={(button) => (
					<button type="button" {...button} className={look.chosen} aria-label={`${say.where}: ${folder.path}`}>
						<Icon name="folder" />
						<span>{several ? `${named(folder.path)} · ${folder.on}` : named(folder.path)}</span>
						<Icon name="chevron" />
					</button>
				)}
			/>
			<p className={look.how}>{folder.copy ? say.copy : say.direct}</p>
			{refused && <Notice tone="warning">{refused}</Notice>}
			<Dialog open={!!asked} onClose={() => !busy && setAsked(undefined)} title={say.share}>
				{asked && (
					<>
						<p className={look.path}>{asked.path}</p>
						{asked.project ? (
							<>
								<p>
									{say.project} <strong className={look.path}>{asked.project}</strong>
								</p>
								<p>{say.whole}</p>
							</>
						) : (
							<p>{asked.repository ? say.repository : say.plain}</p>
						)}
						{asked.inside && <p>{`${say.inside} ${asked.inside}`}</p>}
						{asked.keys && <Notice tone="warning">{say.keys}</Notice>}
						{asked.network && <Notice tone="warning">{say.network}</Notice>}
						<div className={look.choice}>
							<Button kind="quiet" data-autofocus disabled={busy} onClick={() => setAsked(undefined)}>
								{say.no}
							</Button>
							<Button kind="main" busy={busy} onClick={() => share(asked)}>
								{say.yes}
							</Button>
						</div>
					</>
				)}
			</Dialog>
		</div>
	);
}
