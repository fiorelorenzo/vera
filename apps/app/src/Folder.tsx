import {
	type Computer,
	type ComputerId,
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
	Dots,
	Icon,
	IconButton,
	LanguageContext,
	Menu,
	type MenuItem,
	Notice,
	useWaiting,
	useWords,
	words,
} from "@vera/ui";
import { useCallback, useContext, useRef, useState } from "react";
import look from "./Folder.module.css";
import { failureOf, failures } from "./failures";
import { type Choice, named, same } from "./folders";
import type { ThisComputerState } from "./ThisComputer";

const all = words({
	it: {
		work: "Lavora in una cartella",
		drop: "Togli la cartella",
		copy: "In una copia: i tuoi file non cambiano",
		direct: "Scrive direttamente qui",
		new: "Nuova cartella",
		share: "Condividi cartella",
		yes: "Condividi",
		no: "Annulla",
		repository: "È un progetto git: gli agenti lavorano su una copia, i tuoi file non cambiano.",
		project: "È dentro il progetto git",
		whole:
			"Gli agenti lavorano su una copia di tutto il progetto, con tutta la sua storia, partendo da questa cartella. I tuoi file non cambiano.",
		plain: "Gli agenti scrivono direttamente in questa cartella.",
		keys: "Contiene chiavi o password: gli agenti potranno leggerle.",
		programs: "Contiene programmi che esegui: gli agenti potrebbero cambiarli.",
		inside: "È dentro una cartella già condivisa:",
		network: "È su un disco di rete: può essere lento o non esserci.",
		shared: "Cartella condivisa.",
		refused: "Cartella non condivisa",
		close: "Chiudi",
	},
	en: {
		work: "Work in a folder",
		drop: "Stop using the folder",
		copy: "In a copy: your files don't change",
		direct: "Writes directly here",
		new: "New folder",
		share: "Share a folder",
		yes: "Share",
		no: "Cancel",
		repository: "It is a git project: agents work on a copy, your files don't change.",
		project: "It is inside the git project",
		whole:
			"Agents work on a copy of the whole project, with all its history, starting in this folder. Your files don't change.",
		plain: "Agents write directly in this folder.",
		keys: "It holds keys or passwords: agents will be able to read them.",
		programs: "It holds programs you run: agents could change them.",
		inside: "It is inside a folder that is shared already:",
		network: "It is on a network disk: it can be slow, or not be there.",
		shared: "Folder shared.",
		refused: "Folder not shared",
		close: "Close",
	},
});

/** What a field needs to offer folders to work in. */
export type Folders = {
	computers: readonly Computer[];
	/** The person's conversations, for the folders used lately. */
	jobs: readonly Listed[];
	here: ThisComputerState;
};

/**
 * The folder button of a message field: nothing is said of folders until the person presses it. Its menu has those used
 * lately first, then those computers share and, on the computer's own app, a new one from the system's picker, shared
 * only by a yes here. Nothing with no folder to offer.
 */
export function FolderButton({
	folders,
	choices,
	chosen,
	choose,
	on,
}: {
	folders: Folders;
	choices: readonly Choice[];
	chosen: JobFolder | undefined;
	choose(folder: JobFolder): void;
	/** The one computer whose folders can be taken, where the conversation is on one already. */
	on?: ComputerId | undefined;
}) {
	const say = useWords(all);
	const fresh = useNewFolder(folders);
	const local = folders.here.local?.id;
	const here = on === undefined || on === local;
	const several = new Set(choices.map((choice) => choice.computer)).size > 1;

	const items: MenuItem[] = choices.map((choice) => ({
		id: `${choice.computer} ${choice.path}`,
		label: named(choice.path),
		detail: several ? `${choice.on} · ${choice.path}` : choice.path,
		art: <Icon name="folder" />,
		checked: same(chosen, choice),
		onSelect: () => choose(choice),
	}));
	if (here && local)
		items.push({ id: "new", label: say.new, art: <Icon name="plus" />, onSelect: () => fresh.pick(choose) });
	if (items.length === 0) return null;

	return (
		<>
			<Menu
				label={say.work}
				up
				items={items}
				trigger={(button) => (
					<button
						type="button"
						{...button}
						className={look.button}
						aria-label={say.work}
						title={say.work}
						aria-busy={fresh.busy || undefined}
					>
						{fresh.looking ? <Dots /> : <Icon name="folder" />}
					</button>
				)}
			/>
			{fresh.dialogs}
		</>
	);
}

/**
 * A new folder from the system's picker, on the computer's own app only, shared by a yes in its dialog and then
 * taken by whoever asked for it. The dialogs are drawn where the caller puts them.
 */
export function useNewFolder(folders: Folders) {
	const say = useWords(all);
	const said = useWords(failures);
	const language = useContext(LanguageContext);
	const [asked, setAsked] = useState<FolderLook>();
	const [sharing, setSharing] = useState(false);
	const [refused, setRefused] = useState<string>();
	/* From the press until the picker answers, which after the choice is the computer looking at the folder. */
	const [picking, setPicking] = useState(false);
	const looking = useWaiting(picking);
	const take = useRef<(folder: JobFolder) => void>(undefined);
	const local = folders.here.local?.id;

	const why = (error: unknown) => (typeof error === "string" && error ? error : said[failureOf(error)]);
	// The same function from one drawing to the next: the cards that offer it are not drawn anew.
	const pick = useCallback(
		async (then: (folder: JobFolder) => void) => {
			take.current = then;
			setPicking(true);
			try {
				const found = await pickFolder(language);
				if (found) setAsked(found);
			} catch (error) {
				setRefused(typeof error === "string" && error ? error : said[failureOf(error)]);
			}
			setPicking(false);
		},
		[language, said],
	);
	const share = async (found: FolderLook) => {
		if (!local) return;
		setSharing(true);
		try {
			await shareFolder(language);
			await folders.here.readLocal();
			take.current?.({ computer: local, path: found.path });
			announce(say.shared);
		} catch (error) {
			setRefused(why(error));
		}
		setSharing(false);
		setAsked(undefined);
	};

	const dialogs = (
		<>
			<Dialog open={!!asked} onClose={() => !sharing && setAsked(undefined)} title={say.share}>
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
						{asked.programs && <Notice tone="warning">{say.programs}</Notice>}
						{asked.network && <Notice tone="warning">{say.network}</Notice>}
						<div className={look.choice}>
							<Button kind="quiet" data-autofocus disabled={sharing} onClick={() => setAsked(undefined)}>
								{say.no}
							</Button>
							<Button kind="main" busy={sharing} onClick={() => share(asked)}>
								{say.yes}
							</Button>
						</div>
					</>
				)}
			</Dialog>
			<Dialog open={!!refused} onClose={() => setRefused(undefined)} title={say.refused}>
				<p className={look.path}>{refused}</p>
				<div className={look.choice}>
					<Button data-autofocus onClick={() => setRefused(undefined)}>
						{say.close}
					</Button>
				</div>
			</Dialog>
		</>
	);
	return { computer: local, pick, busy: picking, looking, dialogs };
}

/** The folder chosen, over the field, which can be taken away. */
export function FolderChip({
	path,
	copy,
	computer,
	onRemove,
}: {
	path: string;
	/** Whether the work is on a copy; not said where it is not known. */
	copy?: boolean | undefined;
	/** The computer's name, said when folders of several are offered. */
	computer?: string | undefined;
	/** Nothing where the person may only see it. */
	onRemove?: (() => void) | undefined;
}) {
	const say = useWords(all);
	return (
		<div className={look.chip} title={copy === undefined ? path : `${path}: ${copy ? say.copy : say.direct}`}>
			<Icon name="folder" />
			<span>{computer ? `${named(path)} · ${computer}` : named(path)}</span>
			{onRemove && <IconButton icon="close" label={`${say.drop} ${named(path)}`} onClick={onRemove} />}
		</div>
	);
}
