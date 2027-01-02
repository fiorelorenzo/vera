/* What a job changed, beside its conversation: the agent's words first, then the checks it ran, then each file with
   its difference, fetched when it is opened. A line number writes a comment there. */
import type { ChangedFile, FileDiff, Hunk, Review as Listed } from "@vera/client";
import {
	Button,
	Face,
	Icon,
	IconButton,
	type Look,
	Notice,
	plural,
	Segmented,
	Skeleton,
	useFormats,
	useWaiting,
	useWords,
	words,
} from "@vera/ui";
import { type KeyboardEvent, memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Check } from "./checks";
import { type Comment, commentId } from "./comments";
import { marksOfLines, type Piece } from "./marks";
import look from "./Review.module.css";

const all = words({
	it: {
		title: "Modifiche",
		of: (agent: string) => `Modifiche di ${agent}`,
		close: "Chiudi le modifiche",
		loading: "Apro le modifiche…",
		retry: "Riprova",
		failed: "Le modifiche non si sono potute aprire.",
		none: "Ancora nessuna modifica.",
		asleep: (time: string) => `Il computer è spento: l'elenco è fermo al ${time}. Per aprire i file va riacceso.`,
		order: "Ordine",
		bySubject: "Per argomento",
		byFile: "Per file",
		other: "Altri file",
		inPlace: "Qui ci sono solo i file scritti dall'agente, non quelli cambiati dai programmi che ha lanciato.",
		more: plural({
			one: "C'è anche un altro file, che non è in elenco.",
			other: "Ci sono altri {n} file che non sono in elenco.",
		}),
		files: plural({ one: "{n} file", other: "{n} file" }),
		added: "Nuovo",
		removed: "Rimosso",
		renamed: (from: string) => `Rinominato da ${from}`,
		checks: "Controlli",
		passed: "Superato",
		notPassed: "Non superato",
		stale: "Fatto prima delle ultime modifiche",
		reading: "Leggo il file…",
		unavailable: "Adesso non si apre: il computer è spento o non risponde.",
		unknownBefore: "La versione di prima non c'è.",
		binary: "File binario",
		tooLarge: "Troppo grande per confrontarlo",
		tooLargePicture: "Immagine troppo grande",
		cut: "La modifica è molto lunga: qui c'è l'inizio.",
		unchanged: "Nessuna riga cambiata.",
		whole: "Mostra tutto il file",
		before: "Prima",
		after: "Dopo",
		longLine: "riga tagliata",
		lineAdded: "aggiunta",
		lineRemoved: "tolta",
		comment: (line: number) => `Commenta la riga ${line}`,
		commentOld: (line: number) => `Commenta la riga tolta ${line}`,
		lines: (from: number, to: number) => (to > from ? `Righe ${from}-${to}` : `Riga ${from}`),
		write: (agent: string) => `Commento per ${agent}`,
		extend: "Tocca un altro numero per scegliere più righe.",
		add: "Aggiungi",
		cancel: "Annulla",
		notSent: "Da inviare",
		drop: "Togli il commento",
		changed: "La riga è stata cambiata",
		send: plural({ one: "Invia {n} commento", other: "Invia {n} commenti" }),
		notSentFailed: "Non è stato salvato. Riprova.",
		inCopy: (branch: string) => `Le modifiche sono in una copia del progetto (ramo ${branch}).`,
		unsaved: "Non ancora salvate",
		unsavedMore: "Restano nella copia: non entrano nel progetto finché l'agente non le salva (commit).",
		orphans: "Commenti su file che non sono più nell'elenco",
		merge: "Porta nel progetto",
		mergeTip: (into: string, one: boolean) =>
			`Unisce nel ramo ${into} le versioni salvate${one ? ", in un solo commit" : " (merge)"}`,
		rewritten: "La storia del progetto è cambiata da quando il lavoro è cominciato: prima va ripreso com'è ora.",
		catchUp: "Riprendi il progetto",
		asks: "Aspetta una tua risposta.",
		answer: "Rispondi",
		inProject: (into: string) => `Il lavoro è nel progetto (ramo ${into}).`,
		detached: "Il progetto non è su un ramo, quindi il lavoro resta nella copia.",
		publish: "Apri una pull request",
		published: "Pubblicato",
		open: "Apri la pagina",
	},
	en: {
		title: "Changes",
		of: (agent: string) => `Changes by ${agent}`,
		close: "Close the changes",
		loading: "Opening the changes…",
		retry: "Retry",
		failed: "The changes could not be opened.",
		none: "No changes yet.",
		asleep: (time: string) => `The computer is off. This list is from ${time}; turn it on to open the files.`,
		order: "Order",
		bySubject: "By subject",
		byFile: "By file",
		other: "Other files",
		inPlace: "You only see the files the agent wrote here, not the ones changed by programs it ran.",
		more: plural({
			one: "One more file is not listed.",
			other: "{n} more files are not listed.",
		}),
		files: plural({ one: "{n} file", other: "{n} files" }),
		added: "New",
		removed: "Removed",
		renamed: (from: string) => `Renamed from ${from}`,
		checks: "Checks",
		passed: "Passed",
		notPassed: "Failed",
		stale: "Ran before the latest changes",
		reading: "Reading the file…",
		unavailable: "This can't be opened now: the computer is off or not answering.",
		unknownBefore: "The earlier version was not kept.",
		binary: "Binary file",
		tooLarge: "Too large to compare",
		tooLargePicture: "Picture too large",
		cut: "This change is very long. Here is the start.",
		unchanged: "No line changed.",
		whole: "Show the whole file",
		before: "Before",
		after: "After",
		longLine: "line cut",
		lineAdded: "added",
		lineRemoved: "removed",
		comment: (line: number) => `Comment on line ${line}`,
		commentOld: (line: number) => `Comment on removed line ${line}`,
		lines: (from: number, to: number) => (to > from ? `Lines ${from}-${to}` : `Line ${from}`),
		write: (agent: string) => `Comment for ${agent}`,
		extend: "Tap another number to select more lines.",
		add: "Add",
		cancel: "Cancel",
		notSent: "Not sent yet",
		drop: "Remove the comment",
		changed: "The line was changed",
		send: plural({ one: "Send {n} comment", other: "Send {n} comments" }),
		notSentFailed: "It was not saved. Try again.",
		inCopy: (branch: string) => `The changes are in a copy of the project (branch ${branch}).`,
		unsaved: "Not saved yet",
		unsavedMore: "They stay in the copy, and are not part of the project until the agent saves (commits) them.",
		orphans: "Comments on files that are no longer listed",
		merge: "Add to the project",
		mergeTip: (into: string, one: boolean) =>
			`Merges the saved versions into ${into}${one ? ", as a single commit" : ""}`,
		rewritten: "The project's history changed since this work began: it has to take the project as it is now first.",
		catchUp: "Take the project in",
		asks: "It is waiting for your answer.",
		answer: "Answer",
		inProject: (into: string) => `The work is in the project (branch ${into}).`,
		detached: "The project isn't on a branch, so the work stays in the copy.",
		publish: "Open a pull request",
		published: "Published",
		open: "Open the page",
	},
});

export type ReviewProps = {
	/** Nothing while it is asked for. */
	loaded: { review: Listed | null; at: number | null } | undefined;
	failed: boolean;
	onRetry(): void;
	agent: string;
	face: Look;
	/** The computer is off: what is shown is what it last said. */
	asleep: boolean;
	/** The difference of a file; nothing when it cannot be had now. */
	file(path: string, whole: boolean, unsaved: boolean): Promise<FileDiff | null>;
	checks: readonly Check[];
	/** Sent already, with the answers. */
	comments: readonly Comment[];
	/** Written and not sent. */
	drafts: readonly Comment[];
	onDrafts(next: readonly Comment[]): void;
	/** Resolves once the words are safe. */
	onSend(): Promise<void>;
	/** Only the author of the job can bring in and publish. */
	yours: boolean;
	merging: boolean;
	onMerge(): void;
	publishing: boolean;
	onPublish(): void;
	/** Brings the job onto the project as it is now, whose commit is named. */
	onCatchUp(commit: string): void;
	/** The agent waits for an answer, which the conversation holds. */
	asks?: boolean;
	/** What was written could not be kept on this device. */
	unsaved?: boolean;
	/** What was pressed of the two could not be asked. */
	unasked?: boolean;
	onOpenLink(address: string): void;
	onClose(): void;
};

export function Review(props: ReviewProps) {
	const say = useWords(all);
	const formats = useFormats();
	const { loaded, asleep, drafts } = props;
	/** Those that leave at the press: not the ones still being written. */
	const ready = drafts.filter((one) => !one.begun).length;
	const review = loaded?.review;
	const waiting = useWaiting(!loaded && !props.failed);
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
	const [order, setOrder] = useState<"subject" | "file">("subject");
	const [sending, setSending] = useState(false);
	const [notSent, setNotSent] = useState(false);
	const toggle = useCallback((entry: string) => {
		setOpen((was) => {
			const next = new Set(was);
			if (!next.delete(entry)) next.add(entry);
			return next;
		});
	}, []);
	// Who opened it reads it from its name on, with the keyboard or without eyes.
	const heading = useRef<HTMLHeadingElement>(null);
	useEffect(() => heading.current?.focus(), []);
	const byPath = useMemo(() => new Map(review?.files.map((one) => [one.path, one])), [review]);
	const subjects = useMemo(() => {
		const parts = (review?.described?.parts ?? []).map((part) => ({
			...part,
			listed: part.files.flatMap((path) => byPath.get(path) ?? []),
		}));
		const told = new Set(parts.flatMap((part) => part.files));
		const other = review?.files.filter((one) => !told.has(one.path)) ?? [];
		return { parts, other };
	}, [review, byPath]);
	const grouped = order === "subject" && subjects.parts.length > 0;

	/* The entry a comment is shown under: the one it was written on while it is listed, else the other one of its file;
	   none when the file is in neither list. A file may be both committed and changed since. */
	const listed = useMemo(
		() =>
			new Set([
				...(review?.files.map((one) => entryOf(one.path, false)) ?? []),
				...(review?.unsaved.map((one) => entryOf(one.path, true)) ?? []),
			]),
		[review],
	);
	const homeOf = (comment: Comment) =>
		[!!comment.unsaved, !comment.unsaved].map((side) => entryOf(comment.path, side)).find((one) => listed.has(one));
	const commentsOf = (entry: string, all: readonly Comment[]) => all.filter((one) => homeOf(one) === entry);
	const orphans = loaded ? drafts.filter((one) => !homeOf(one)) : [];
	const rows = (files: readonly ChangedFile[], unsaved = false) =>
		files.map((one) => {
			const entry = entryOf(one.path, unsaved);
			return (
				<FileRow
					key={entry}
					file={one}
					unsaved={unsaved}
					open={open.has(entry)}
					onToggle={toggle}
					version={loaded?.at ?? 0}
					load={props.file}
					comments={commentsOf(entry, props.comments)}
					drafts={commentsOf(entry, drafts)}
					allDrafts={drafts}
					onDrafts={props.onDrafts}
					agent={props.agent}
					face={props.face}
				/>
			);
		});

	const send = () => {
		setSending(true);
		setNotSent(false);
		props
			.onSend()
			.catch(() => setNotSent(true))
			.finally(() => setSending(false));
	};

	const branch = review?.branch;
	return (
		<section className={look.review} aria-label={say.of(props.agent)}>
			<header className={look.head}>
				<h2 ref={heading} tabIndex={-1}>
					{say.title}
				</h2>
				<IconButton icon="close" label={say.close} onClick={props.onClose} />
			</header>
			<div className={look.body}>
				{/* Where the changes took the place of the conversation, as on a phone, its card is behind them. */}
				{props.asks && (
					<div className={look.asks}>
						<Notice tone="warning" action={{ label: say.answer, icon: "back", onAct: props.onClose }}>
							{say.asks}
						</Notice>
					</div>
				)}
				{waiting && (
					<Skeleton of="lines" label={say.loading} long={{ action: { label: say.retry, onAct: props.onRetry } }} />
				)}
				{props.failed && (
					<Notice tone="warning" action={{ label: say.retry, onAct: props.onRetry }}>
						{say.failed}
					</Notice>
				)}
				{loaded && !listed.size && <p className={look.quiet}>{say.none}</p>}
				{review && listed.size > 0 && (
					<>
						{asleep && loaded?.at != null && (
							<Notice tone="warning" icon="laptop">
								{say.asleep(formats.dateTime(loaded.at))}
							</Notice>
						)}
						{review.described?.summary && <p className={look.summary}>{review.described.summary}</p>}
						{props.checks.length > 0 && <Checks checks={props.checks} />}
						{subjects.parts.length > 0 && (
							<Segmented
								label={say.order}
								value={order}
								onChange={setOrder}
								options={[
									{ value: "subject", label: say.bySubject },
									{ value: "file", label: say.byFile },
								]}
							/>
						)}
						{grouped ? (
							<>
								{subjects.parts.map((part) => (
									<section key={`${part.title}\n${part.why}`} className={look.subject}>
										<h3>
											<span>{part.title}</span>
											<Counts files={part.listed} />
										</h3>
										<p>{part.why}</p>
										<ul>{rows(part.listed)}</ul>
									</section>
								))}
								{subjects.other.length > 0 && (
									<section className={look.subject}>
										<h3>
											<span>{say.other}</span>
											<Counts files={subjects.other} />
										</h3>
										<ul>{rows(subjects.other)}</ul>
									</section>
								)}
							</>
						) : (
							review.files.length > 0 && <ul className={look.files}>{rows(review.files)}</ul>
						)}
						{review.more > 0 && <p className={look.quiet}>{say.more(review.more)}</p>}
						{review.in_place && <p className={look.quiet}>{say.inPlace}</p>}
						{review.unsaved.length > 0 && (
							<section className={look.subject}>
								<h3>
									<span>{say.unsaved}</span>
									<Counts files={review.unsaved} />
								</h3>
								<p>{say.unsavedMore}</p>
								<ul>{rows(review.unsaved, true)}</ul>
							</section>
						)}
					</>
				)}
				{orphans.length > 0 && (
					<section className={look.subject}>
						<h3>
							<span>{say.orphans}</span>
						</h3>
						{orphans.map((one) => (
							<div key={one.id} className={look.comment}>
								<p className={look.whose}>
									<span>
										<code>{one.path}</code> {say.lines(one.line, one.last ?? one.line)}
									</span>
									<IconButton
										icon="trash"
										label={say.drop}
										onClick={() => props.onDrafts(drafts.filter((other) => other.id !== one.id))}
									/>
								</p>
								<p>{one.text}</p>
							</div>
						))}
					</section>
				)}
				{branch && branch.commits > 0 && (
					<section className={look.branch}>
						<p>
							{branch.ahead === 0 && branch.into ? say.inProject(branch.into) : say.inCopy(branch.name)}
							{!branch.into && ` ${say.detached}`}
						</p>
						{branch.published != null && (
							<p className={look.published}>
								<Icon name="check" /> {say.published}
								{branch.published && <code>{branch.published}</code>}
								{branch.published && (
									<Button kind="quiet" onClick={() => props.onOpenLink(branch.published as string)}>
										{say.open}
									</Button>
								)}
							</p>
						)}
						{props.yours && (
							<div className={look.actions}>
								{branch.commit && branch.ahead > 0 && branch.into && (
									<Button
										kind="main"
										busy={props.merging}
										disabled={asleep}
										tip={say.mergeTip(branch.into, branch.squashed)}
										onClick={props.onMerge}
									>
										{say.merge}
									</Button>
								)}
								{branch.published == null && (
									<Button busy={props.publishing} onClick={props.onPublish}>
										{say.publish}
									</Button>
								)}
							</div>
						)}
						{branch.rewritten && <Notice tone="warning">{say.rewritten}</Notice>}
						{branch.rewritten && props.yours && (
							<div className={look.actions}>
								<Button onClick={() => props.onCatchUp(branch.rewritten as string)}>{say.catchUp}</Button>
							</div>
						)}
						{props.unasked && <p role="alert">{say.notSentFailed}</p>}
					</section>
				)}
			</div>
			{ready > 0 && (
				<footer className={look.foot}>
					{(notSent || props.unsaved) && <span role="alert">{say.notSentFailed}</span>}
					<Button kind="main" busy={sending} onClick={send}>
						{say.send(ready)}
					</Button>
				</footer>
			)}
		</section>
	);
}

/** The lines added and removed by some files, as far as they can be counted. */
export function Counts({ files }: { files: readonly Pick<ChangedFile, "added" | "removed">[] }) {
	const added = files.reduce((sum, one) => sum + (one.added ?? 0), 0);
	const removed = files.reduce((sum, one) => sum + (one.removed ?? 0), 0);
	// Pictures and binaries have no lines: nothing is said rather than none.
	return added || removed ? <LineCounts added={added} removed={removed} /> : null;
}

export function LineCounts({ added, removed }: { added: number; removed: number }) {
	return (
		<span className={look.counts}>
			<i>{`+${added}`}</i> <s>{`−${removed}`}</s>
		</span>
	);
}

function Checks({ checks }: { checks: readonly Check[] }) {
	const say = useWords(all);
	const [shown, setShown] = useState<string>();
	return (
		<section className={look.checks}>
			<h3>{say.checks}</h3>
			<ul>
				{checks.map((check) => (
					<li key={check.command} data-ok={check.ok}>
						<button
							type="button"
							aria-expanded={shown === check.command}
							onClick={() => setShown(shown === check.command ? undefined : check.command)}
						>
							<Icon name={check.ok ? "check" : "close"} />
							<code>{check.command}</code>
							<small>
								{check.ok ? say.passed : say.notPassed}
								{check.stale && `. ${say.stale}`}
							</small>
						</button>
						{shown === check.command && check.output && <pre>{check.output}</pre>}
					</li>
				))}
			</ul>
		</section>
	);
}

type FileProps = {
	file: ChangedFile;
	/** Of what no commit holds. */
	unsaved: boolean;
	open: boolean;
	onToggle(entry: string): void;
	/** Grows when the list is said anew: an open difference is read again. */
	version: number;
	load: ReviewProps["file"];
	comments: readonly Comment[];
	drafts: readonly Comment[];
	allDrafts: readonly Comment[];
	onDrafts: ReviewProps["onDrafts"];
	agent: string;
	face: Look;
};

/** A file of the list. One that is closed costs a line, however many there are. */
const FileRow = memo(
	function FileRow({ file, open, onToggle, ...rest }: FileProps) {
		const say = useWords(all);
		const slash = file.path.lastIndexOf("/");
		const waiting = rest.comments.length + rest.drafts.length;
		return (
			<li className={look.file}>
				<button
					type="button"
					className={look.name}
					aria-expanded={open}
					onClick={() => onToggle(entryOf(file.path, rest.unsaved))}
				>
					<Icon name="chevron" />
					<span>
						<b>{file.path.slice(slash + 1)}</b>
						<small>
							{file.state === "added" && `${say.added}. `}
							{file.state === "removed" && `${say.removed}. `}
							{file.state === "renamed" && `${say.renamed(file.from ?? "")}. `}
							{file.path.slice(0, Math.max(0, slash))}
						</small>
					</span>
					{waiting > 0 && <em>{waiting}</em>}
					{file.added !== null || file.removed !== null ? (
						<LineCounts added={file.added ?? 0} removed={file.removed ?? 0} />
					) : null}
				</button>
				{open && <FileView file={file} {...rest} />}
			</li>
		);
	},
	(a, b) =>
		a.file === b.file &&
		a.open === b.open &&
		a.version === b.version &&
		// A closed file says how many comments it has.
		a.comments.length === b.comments.length &&
		a.drafts.length === b.drafts.length &&
		// The rest is read only by an open file.
		(!a.open || (a.allDrafts === b.allDrafts && a.comments.every((one, at) => one.answer === b.comments[at]?.answer))),
);

/** The difference of one file. What was there stays on the screen while a newer one is asked for. */
function FileView({ file, load, unsaved, version, ...comments }: Omit<FileProps, "open" | "onToggle">) {
	const say = useWords(all);
	const formats = useFormats();
	const [whole, setWhole] = useState(false);
	const [tries, setTries] = useState(0);
	/** Nothing while it is asked for, `null` when it cannot be had. */
	const [diff, setDiff] = useState<FileDiff | null>();
	// biome-ignore lint/correctness/useExhaustiveDependencies: another try, and a list said anew, ask again
	useEffect(() => {
		let live = true;
		load(file.path, whole, unsaved).then(
			(found) => live && setDiff(found),
			() => live && setDiff(null),
		);
		return () => {
			live = false;
		};
	}, [load, file.path, whole, unsaved, tries, version]);
	const waiting = useWaiting(diff === undefined);
	const again = () => {
		setDiff(undefined);
		setTries(tries + 1);
	};
	if (waiting || diff === undefined) {
		return waiting ? (
			<Skeleton of="lines" label={say.reading} long={{ action: { label: say.retry, onAct: again } }} />
		) : null;
	}
	if (diff === null) {
		return (
			<div className={look.said}>
				<p>{say.unavailable}</p>
				<Button kind="quiet" onClick={again}>
					{say.retry}
				</Button>
			</div>
		);
	}
	const size = (bytes: number | null) => (bytes === null ? "" : formats.bytes(bytes));
	const sizes = [size(diff.size_before), size(diff.size)].filter(Boolean).join(" → ");
	const said = (text: string) => <p className={look.said}>{text}</p>;
	if (file.content === "picture") {
		const picture = (side: FileDiff["before"], label: string, there: boolean) =>
			there && (
				<figure>
					<figcaption>{label}</figcaption>
					{side ? (
						<img src={`data:${side.mime};base64,${side.data}`} alt={`${label}: ${file.path}`} />
					) : (
						<p>{say.tooLargePicture}</p>
					)}
				</figure>
			);
		return (
			<div className={look.pictures}>
				{picture(diff.before, say.before, diff.size_before !== null)}
				{picture(diff.after, say.after, diff.size !== null)}
				{diff.unknown_before && said(say.unknownBefore)}
			</div>
		);
	}
	if (file.content === "binary") return said(`${say.binary}, ${sizes}`);
	if (diff.unknown_before) return said(say.unknownBefore);
	if (!diff.hunks.length)
		return said(diff.cut || (diff.size ?? 0) > 4 * 1024 * 1024 ? `${say.tooLarge}, ${sizes}` : say.unchanged);
	return (
		<>
			<Difference file={file} unsaved={unsaved} hunks={diff.hunks} {...comments} />
			{diff.cut && said(say.cut)}
			{diff.folded && !whole && (
				<Button
					kind="quiet"
					onClick={() => {
						setDiff(undefined);
						setWhole(true);
					}}
				>
					{say.whole}
				</Button>
			)}
		</>
	);
}

/** A line of a difference with its place. */
type Row = { key: string; number: number; removed: boolean; text: string };

function Difference({
	file,
	unsaved,
	hunks,
	comments,
	drafts,
	allDrafts,
	onDrafts,
	agent,
	face,
}: Omit<FileProps, "open" | "onToggle" | "version" | "load"> & { hunks: readonly Hunk[] }) {
	/** The one line number the Tab key reaches: the arrows go to the others. */
	const [reached, setReached] = useState<string>();
	const say = useWords(all);
	/** The comment being written on this file: kept with the drafts, so that closing the app loses nothing of it. */
	const begun = drafts.find((one) => one.begun);
	// Numbered once, with the words that changed marked.
	const parts = useMemo(
		() =>
			hunks.map((hunk) => {
				let [old, now] = [hunk.old, hunk.new];
				const marks = marksOfLines(hunk.lines);
				return hunk.lines.map((line, at) => {
					const removed = line.kind === "removed";
					const number = removed ? old : now;
					if (line.kind !== "added") old++;
					if (!removed) now++;
					const row: Row = { key: `${removed ? "-" : ""}${number}`, number, removed, text: line.text };
					return { line, row, marks: marks.get(at) };
				});
			}),
		[hunks],
	);
	const rows = useMemo(() => parts.flatMap((part) => part.map((one) => one.row)), [parts]);

	// Each comment under the last line it quotes, where that line still is; one whose line changed, by its number.
	const placed = useMemo(() => {
		const under = new Map<string, { comment: Comment; changed: boolean; draft: boolean }[]>();
		const above: { comment: Comment; changed: boolean; draft: boolean }[] = [];
		const place = (comment: Comment, draft: boolean) => {
			const end = comment.last ?? comment.line;
			const quoted = comment.quote.at(-1);
			// The same words at the same number, or the only ones like them: a line such as "}" is not told apart otherwise.
			const like = rows.filter((row) => row.removed === comment.removed && row.text === quoted);
			const same = like.find((row) => row.number === end) ?? (like.length === 1 ? like[0] : undefined);
			const row = same ?? rows.find((one) => !one.removed && one.number === end);
			const entry = { comment, changed: !same, draft };
			if (!row) above.push(entry);
			else under.set(row.key, [...(under.get(row.key) ?? []), entry]);
		};
		for (const one of comments) place(one, false);
		for (const one of drafts) if (!one.begun) place(one, true);
		return { under, above };
	}, [rows, comments, drafts]);

	const keep = (next?: Comment) => onDrafts([...allDrafts.filter((one) => one !== begun), ...(next ? [next] : [])]);
	const tap = (row: Row) => {
		// A second number on the same side takes the lines in between.
		const other = begun?.removed === row.removed ? begun : undefined;
		const line = Math.min(row.number, other?.line ?? row.number);
		const end = other && row.number < other.line ? (other.last ?? other.line) : row.number;
		keep({
			id: begun?.id ?? commentId(),
			path: file.path,
			line,
			last: end > line ? end : undefined,
			removed: row.removed,
			quote: rows
				.filter((one) => one.removed === row.removed && one.number >= line && one.number <= end)
				.map((one) => one.text),
			text: begun?.text ?? "",
			begun: true,
			unsaved,
		});
	};
	/** Closing the box goes back to the number it was opened from. */
	const back = (from: Element) => from.closest("[data-row]")?.querySelector<HTMLElement>("button[data-line]")?.focus();
	const cancel = (from: Element) => {
		back(from);
		keep();
	};
	const add = (from: Element) => {
		const said = begun?.text.trim();
		if (!begun || !said) return;
		back(from);
		keep({ ...begun, text: said, begun: undefined });
	};
	const walk = (event: KeyboardEvent<HTMLButtonElement>) => {
		const by = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
		if (!by) return;
		event.preventDefault();
		const lines = [
			...(event.currentTarget.closest(`.${look.difference}`)?.querySelectorAll<HTMLElement>("button[data-line]") ?? []),
		];
		lines[lines.indexOf(event.currentTarget) + by]?.focus();
	};

	const note = ({ comment, changed, draft }: { comment: Comment; changed: boolean; draft: boolean }) => (
		<div key={comment.id} className={look.comment}>
			{(draft || changed) && (
				<p className={look.whose}>
					<span>
						{draft && say.notSent}
						{changed && <strong>{say.changed}</strong>}
					</span>
					{draft && (
						<IconButton
							icon="trash"
							label={say.drop}
							onClick={() => onDrafts(allDrafts.filter((one) => one.id !== comment.id))}
						/>
					)}
				</p>
			)}
			{changed && <code>{comment.quote.at(-1)}</code>}
			<p>{comment.text}</p>
			{comment.answer !== undefined && (
				<div className={look.answer}>
					<Face look={face} state="ready" />
					<p>
						<span className="unseen">{agent}</span>
						{comment.answer}
					</p>
				</div>
			)}
		</div>
	);

	const writingOn = (row: Row) => begun?.removed === row.removed && (begun.last ?? begun.line) === row.number;
	const composer = (): ReactNode =>
		begun && (
			<form
				className={look.composer}
				onSubmit={(event) => {
					event.preventDefault();
					add(event.currentTarget);
				}}
			>
				<label htmlFor={`comment-${file.path}`}>{say.lines(begun.line, begun.last ?? begun.line)}</label>
				<textarea
					id={`comment-${file.path}`}
					// biome-ignore lint/a11y/noAutofocus: the person just asked to write here
					autoFocus
					rows={2}
					placeholder={say.write(agent)}
					value={begun.text}
					onChange={(event) => keep({ ...begun, text: event.target.value })}
					onKeyDown={(event) => {
						if (event.key === "Escape") {
							event.preventDefault();
							cancel(event.currentTarget);
						} else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
							event.preventDefault();
							add(event.currentTarget);
						}
					}}
				/>
				<small>{say.extend}</small>
				<div className={look.actions}>
					<Button kind="quiet" onClick={(event) => cancel(event.currentTarget)}>
						{say.cancel}
					</Button>
					<Button kind="main" type="submit">
						{say.add}
					</Button>
				</div>
			</form>
		);

	return (
		<div className={look.difference}>
			{placed.above.map(note)}
			{/* The line it was opened on is no longer in the difference: what was typed stays in sight. */}
			{!rows.some(writingOn) && composer()}
			{parts.map((part) => (
				<div key={part[0]?.row.key} className={look.hunk}>
					{part.map(({ line, row, marks }) => {
						const chosen =
							begun?.removed === row.removed && row.number >= begun.line && row.number <= (begun.last ?? begun.line);
						return (
							<div key={row.key} data-row="">
								<div className={look.line} data-kind={line.kind} data-chosen={chosen || undefined}>
									<button
										type="button"
										data-line=""
										tabIndex={row.key === (reached ?? rows[0]?.key) ? 0 : -1}
										onFocus={() => setReached(row.key)}
										onKeyDown={walk}
										aria-label={row.removed ? say.commentOld(row.number) : say.comment(row.number)}
										onClick={() => tap(row)}
									>
										{row.number}
									</button>
									<span aria-hidden="true">{line.kind === "added" ? "+" : line.kind === "removed" ? "−" : ""}</span>
									<code>
										{line.kind !== "same" && (
											<span className="unseen">{`${line.kind === "added" ? say.lineAdded : say.lineRemoved}: `}</span>
										)}
										{marks ? <Marked pieces={marks} /> : line.text}
										{line.cut && <em>{` … ${say.longLine}`}</em>}
									</code>
								</div>
								{placed.under.get(row.key)?.map(note)}
								{writingOn(row) && composer()}
							</div>
						);
					})}
				</div>
			))}
		</div>
	);
}

/** What tells a file of one list from the same file of the other. */
const entryOf = (path: string, unsaved: boolean) => `${unsaved ? "+" : "-"}${path}`;

const Marked = ({ pieces }: { pieces: readonly Piece[] }) =>
	pieces.map((piece, at) =>
		// biome-ignore lint/suspicious/noArrayIndexKey: the pieces of a line are never reordered
		piece.changed ? <mark key={at}>{piece.text}</mark> : piece.text,
	);
