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
import { useContext, useState } from "react";
import look from "./Folder.module.css";
import { failureOf, failures } from "./failures";
import { type Choice, named, same } from "./folders";
import type { ThisComputerState } from "./ThisComputer";

const all = words({
	it: {
		work: "Lavora in una cartella",
		drop: "Togli la cartella",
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
	const said = useWords(failures);
	const language = useContext(LanguageContext);
	const [asked, setAsked] = useState<FolderLook>();
	const [busy, setBusy] = useState(false);
	const [refused, setRefused] = useState<string>();
	/* From the press until the picker answers, which after the choice is the computer looking at the folder. */
	const [picking, setPicking] = useState(false);
	const looking = useWaiting(picking);
	const local = folders.here.local?.id;
	const here = on === undefined || on === local ? local : undefined;
	const several = new Set(choices.map((choice) => choice.computer)).size > 1;

	const why = (error: unknown) => (typeof error === "string" && error ? error : said[failureOf(error)]);
	const pick = async () => {
		setPicking(true);
		try {
			const found = await pickFolder(language);
			if (found) setAsked(found);
		} catch (error) {
			setRefused(why(error));
		}
		setPicking(false);
	};
	const share = async (found: FolderLook) => {
		if (!here) return;
		setBusy(true);
		try {
			await shareFolder(language);
			await folders.here.readLocal();
			choose({ computer: here, path: found.path });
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
		checked: same(chosen, choice),
		onSelect: () => choose(choice),
	}));
	if (here) items.push({ id: "new", label: say.new, art: <Icon name="plus" />, onSelect: pick });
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
						aria-busy={picking || undefined}
					>
						{looking ? <Dots /> : <Icon name="folder" />}
					</button>
				)}
			/>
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
						{asked.programs && <Notice tone="warning">{say.programs}</Notice>}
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
