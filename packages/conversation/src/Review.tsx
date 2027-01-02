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
import { memo, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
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
		failed: "Non è stato possibile avere le modifiche.",
		none: "Nessuna modifica finora. Compaiono qui quando l'agente cambia qualcosa.",
		asleep: (time: string) =>
			`Il computer è spento. Questo è l'elenco di quando l'agente ha finito, ${time}: il contenuto dei file si vede quando il computer si riaccende.`,
		order: "Ordine",
		bySubject: "Per argomento",
		byFile: "Per file",
		other: "Altri file",
		inPlace:
			"Qui l'agente lavora direttamente nella cartella: si vedono i file che ha scritto, non quelli cambiati dai suoi comandi.",
		more: plural({
			one: "C'è anche {n} altro file, non elencato.",
			other: "Ci sono anche {n} altri file, non elencati.",
		}),
		files: plural({ one: "{n} file", other: "{n} file" }),
		added: "Nuovo",
		removed: "Rimosso",
		renamed: (from: string) => `Rinominato da ${from}`,
		checks: "Controlli",
		passed: "Superato",
		notPassed: "Non superato",
		stale: "Prima dell'ultima modifica",
		reading: "Leggo il file…",
		unavailable: "Il contenuto non si può avere adesso: il computer è spento o non risponde.",
		unknownBefore: "Com'era prima non è stato conservato.",
		binary: "File binario",
		tooLarge: "File troppo grande per mostrare le differenze",
		tooLargePicture: "Immagine troppo grande da mostrare",
		cut: "La modifica è molto grande: qui c'è solo l'inizio.",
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
		mine: "Il tuo commento",
		notSent: "Da inviare",
		drop: "Togli il commento",
		changed: "La riga è stata cambiata",
		send: plural({ one: "Invia {n} commento", other: "Invia {n} commenti" }),
		notSentFailed: "Non è stato salvato. Riprova.",
		inCopy: (branch: string) => `Le modifiche sono in una copia, sul ramo ${branch}.`,
		notCommitted: "Ci sono modifiche che l'agente non ha ancora salvato in un commit: restano nella copia.",
		merge: (into: string) => `Porta in ${into}`,
		mergeTip: "Porta nel progetto i commit di questo lavoro",
		inProject: (into: string) => `I commit sono in ${into}.`,
		detached: "Il progetto non è su un ramo: i commit restano su quello del lavoro.",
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
		failed: "The changes could not be had.",
		none: "No changes so far. They show here when the agent changes something.",
		asleep: (time: string) =>
			`The computer is off. This is the list from when the agent finished, ${time}: the content of the files shows when the computer is on again.`,
		order: "Order",
		bySubject: "By subject",
		byFile: "By file",
		other: "Other files",
		inPlace:
			"Here the agent works in the folder itself: you see the files it wrote, not the ones its commands changed.",
		more: plural({
			one: "There is also {n} more file, not listed.",
			other: "There are also {n} more files, not listed.",
		}),
		files: plural({ one: "{n} file", other: "{n} files" }),
		added: "New",
		removed: "Removed",
		renamed: (from: string) => `Renamed from ${from}`,
		checks: "Checks",
		passed: "Passed",
		notPassed: "Failed",
		stale: "Before the last change",
		reading: "Reading the file…",
		unavailable: "The content cannot be had now: the computer is off or does not answer.",
		unknownBefore: "How it was before was not kept.",
		binary: "Binary file",
		tooLarge: "Too large a file to show its differences",
		tooLargePicture: "Too large a picture to show",
		cut: "The change is very large: only its start is here.",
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
		extend: "Tap another number to take more lines.",
		add: "Add",
		cancel: "Cancel",
		mine: "Your comment",
		notSent: "Not sent yet",
		drop: "Remove the comment",
		changed: "The line was changed",
		send: plural({ one: "Send {n} comment", other: "Send {n} comments" }),
		notSentFailed: "It was not saved. Try again.",
		inCopy: (branch: string) => `The changes are in a copy, on the branch ${branch}.`,
		notCommitted: "Some changes the agent has not committed yet: they stay in the copy.",
		merge: (into: string) => `Bring into ${into}`,
		mergeTip: "Brings the commits of this work into the project",
		inProject: (into: string) => `The commits are in ${into}.`,
		detached: "The project is on no branch: the commits stay on the branch of the work.",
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
	file(path: string, whole: boolean): Promise<FileDiff | null>;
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
	/** What was pressed of the two could not be asked. */
	unasked?: boolean;
	onOpenLink(address: string): void;
	onClose(): void;
};

export function Review(props: ReviewProps) {
	const say = useWords(all);
	const formats = useFormats();
	const { loaded, asleep, drafts } = props;
	const review = loaded?.review;
	const waiting = useWaiting(!loaded && !props.failed);
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
	const [order, setOrder] = useState<"subject" | "file">("subject");
	const [sending, setSending] = useState(false);
	const [notSent, setNotSent] = useState(false);
	const toggle = useCallback((path: string) => {
		setOpen((was) => {
			const next = new Set(was);
			if (!next.delete(path)) next.add(path);
			return next;
		});
	}, []);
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

	// A comment of a file that is no longer listed is still shown, under the list.
	const commentsOf = (path: string, all: readonly Comment[]) => all.filter((one) => one.path === path);
	const rows = (files: readonly ChangedFile[]) =>
		files.map((one) => (
			<FileRow
				key={one.path}
				file={one}
				open={open.has(one.path)}
				onToggle={toggle}
				version={loaded?.at ?? 0}
				load={props.file}
				comments={commentsOf(one.path, props.comments)}
				drafts={commentsOf(one.path, drafts)}
				allDrafts={drafts}
				onDrafts={props.onDrafts}
				agent={props.agent}
				face={props.face}
			/>
		));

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
				<h2>{say.title}</h2>
				<IconButton icon="close" label={say.close} onClick={props.onClose} />
			</header>
			<div className={look.body}>
				{waiting && (
					<Skeleton of="lines" label={say.loading} long={{ action: { label: say.retry, onAct: props.onRetry } }} />
				)}
				{props.failed && (
					<Notice tone="warning" action={{ label: say.retry, onAct: props.onRetry }}>
						{say.failed}
					</Notice>
				)}
				{loaded && !review?.files.length && <p className={look.quiet}>{say.none}</p>}
				{review && review.files.length > 0 && (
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
							<ul className={look.files}>{rows(review.files)}</ul>
						)}
						{review.more > 0 && <p className={look.quiet}>{say.more(review.more)}</p>}
						{review.in_place && <p className={look.quiet}>{say.inPlace}</p>}
					</>
				)}
				{branch && branch.commits > 0 && (
					<section className={look.branch}>
						<p>
							{branch.ahead === 0 && branch.into ? say.inProject(branch.into) : say.inCopy(branch.name)}
							{!branch.into && ` ${say.detached}`}
						</p>
						{branch.uncommitted && <p className={look.quiet}>{say.notCommitted}</p>}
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
								{branch.ahead > 0 && branch.into && (
									<Button kind="main" busy={props.merging} disabled={asleep} tip={say.mergeTip} onClick={props.onMerge}>
										{say.merge(branch.into)}
									</Button>
								)}
								{branch.published == null && (
									<Button busy={props.publishing} onClick={props.onPublish}>
										{say.publish}
									</Button>
								)}
							</div>
						)}
						{props.unasked && <p role="alert">{say.notSentFailed}</p>}
					</section>
				)}
			</div>
			{drafts.length > 0 && (
				<footer className={look.foot}>
					{notSent && <span role="alert">{say.notSentFailed}</span>}
					<Button kind="main" busy={sending} onClick={send}>
						{say.send(drafts.length)}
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
	open: boolean;
	onToggle(path: string): void;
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
	function FileRow({ file, open, onToggle, version, ...rest }: FileProps) {
		const say = useWords(all);
		const slash = file.path.lastIndexOf("/");
		const waiting = rest.comments.length + rest.drafts.length;
		return (
			<li className={look.file}>
				<button type="button" className={look.name} aria-expanded={open} onClick={() => onToggle(file.path)}>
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
				{open && <FileView key={version} file={file} {...rest} />}
			</li>
		);
	},
	(a, b) =>
		a.file === b.file &&
		a.open === b.open &&
		a.version === b.version &&
		// The rest is read only by an open file.
		(!a.open ||
			(a.allDrafts === b.allDrafts &&
				a.comments.length === b.comments.length &&
				a.comments.every((one, at) => one.answer === b.comments[at]?.answer))),
);

function FileView({ file, load, ...comments }: Omit<FileProps, "open" | "onToggle" | "version">) {
	const say = useWords(all);
	const formats = useFormats();
	const [whole, setWhole] = useState(false);
	const [tries, setTries] = useState(0);
	/** Nothing while it is asked for, `null` when it cannot be had. */
	const [diff, setDiff] = useState<FileDiff | null>();
	// biome-ignore lint/correctness/useExhaustiveDependencies: another try asks again
	useEffect(() => {
		let live = true;
		load(file.path, whole).then(
			(found) => live && setDiff(found),
			() => live && setDiff(null),
		);
		return () => {
			live = false;
		};
	}, [load, file.path, whole, tries]);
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
			<Difference file={file} hunks={diff.hunks} {...comments} />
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
	hunks,
	comments,
	drafts,
	allDrafts,
	onDrafts,
	agent,
	face,
}: Omit<FileProps, "open" | "onToggle" | "version" | "load"> & { hunks: readonly Hunk[] }) {
	const say = useWords(all);
	/** The lines a comment is being written on. */
	const [writing, setWriting] = useState<{ from: Row; to: Row }>();
	const [text, setText] = useState("");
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
			const same = rows
				.filter((row) => row.removed === comment.removed && row.text === quoted)
				.sort((a, b) => Math.abs(a.number - end) - Math.abs(b.number - end))[0];
			const row = same ?? rows.find((one) => !one.removed && one.number === end);
			const entry = { comment, changed: !same, draft };
			if (!row) above.push(entry);
			else under.set(row.key, [...(under.get(row.key) ?? []), entry]);
		};
		for (const one of comments) place(one, false);
		// While they leave, the drafts are already among what was sent.
		for (const one of drafts) if (!comments.some((other) => other.id === one.id)) place(one, true);
		return { under, above };
	}, [rows, comments, drafts]);

	const tap = (row: Row) => {
		setWriting((was) => {
			// A second number on the same side takes the lines in between.
			if (!was || was.from.removed !== row.removed) return { from: row, to: row };
			if (row.number < was.from.number) return { from: row, to: was.to };
			return { from: was.from, to: row };
		});
	};
	const cancel = () => {
		setWriting(undefined);
		setText("");
	};
	const add = () => {
		if (!writing || !text.trim()) return;
		const { from, to } = writing;
		const quote = rows
			.filter((row) => row.removed === from.removed && row.number >= from.number && row.number <= to.number)
			.map((row) => row.text);
		onDrafts([
			...allDrafts,
			{
				id: commentId(),
				path: file.path,
				line: from.number,
				last: to.number > from.number ? to.number : undefined,
				removed: from.removed,
				quote,
				text: text.trim(),
			},
		]);
		cancel();
	};

	const note = ({ comment, changed, draft }: { comment: Comment; changed: boolean; draft: boolean }) => (
		<div key={comment.id} className={look.comment}>
			<p className={look.whose}>
				<span>
					{draft ? say.notSent : say.mine}
					{changed && <strong>{say.changed}</strong>}
				</span>
				{draft && (
					<IconButton
						icon="close"
						label={say.drop}
						onClick={() => onDrafts(allDrafts.filter((one) => one.id !== comment.id))}
					/>
				)}
			</p>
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

	const composer = (row: Row): ReactNode =>
		writing?.to.key === row.key && (
			<form
				className={look.composer}
				onSubmit={(event) => {
					event.preventDefault();
					add();
				}}
			>
				<label htmlFor={`comment-${file.path}`}>{say.lines(writing.from.number, writing.to.number)}</label>
				<textarea
					id={`comment-${file.path}`}
					// biome-ignore lint/a11y/noAutofocus: the person just asked to write here
					autoFocus
					rows={2}
					placeholder={say.write(agent)}
					value={text}
					onChange={(event) => setText(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Escape") {
							event.preventDefault();
							cancel();
						} else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
							event.preventDefault();
							add();
						}
					}}
				/>
				<small>{say.extend}</small>
				<div className={look.actions}>
					<Button kind="quiet" onClick={cancel}>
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
			{parts.map((part) => (
				<div key={part[0]?.row.key} className={look.hunk}>
					{part.map(({ line, row, marks }) => {
						const chosen =
							writing &&
							writing.from.removed === row.removed &&
							row.number >= writing.from.number &&
							row.number <= writing.to.number;
						return (
							<div key={row.key}>
								<div className={look.line} data-kind={line.kind} data-chosen={chosen || undefined}>
									<button
										type="button"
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
								{composer(row)}
							</div>
						);
					})}
				</div>
			))}
		</div>
	);
}

const Marked = ({ pieces }: { pieces: readonly Piece[] }) =>
	pieces.map((piece, at) =>
		// biome-ignore lint/suspicious/noArrayIndexKey: the pieces of a line are never reordered
		piece.changed ? <mark key={at}>{piece.text}</mark> : piece.text,
	);
