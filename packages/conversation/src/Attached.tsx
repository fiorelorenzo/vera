import type { FileRef } from "@vera/client";
import { announce, Button, Dialog, FileTile, useWords, words } from "@vera/ui";
import { memo, useEffect, useRef, useState } from "react";
import look from "./Attached.module.css";
import { address, type Files, isPicture, useFiles } from "./files";

const all = words({
	it: {
		saved: "Salvato in Download",
		notSaved: "Non è stato possibile salvarlo",
		notOpened: "Non è stato possibile aprirlo",
		away: "Non disponibile senza connessione",
		loading: "Caricamento",
		sending: "Invio",
		save: "Salva",
	},
	en: {
		saved: "Saved in Downloads",
		notSaved: "It could not be saved",
		notOpened: "It could not be opened",
		away: "Not available without a connection",
		loading: "Loading",
		sending: "Sending",
		save: "Save",
	},
});

/** A picture is asked for once it is near the screen, and let go when its message leaves the page. */
function useThumbnail(files: Files | null, file: FileRef) {
	const [shown, setShown] = useState<{ url?: string; away?: boolean }>({});
	const here = useRef<HTMLDivElement>(null);
	const picture = isPicture(file);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a file is what its id says, and is asked for once
	useEffect(() => {
		const node = here.current;
		if (!picture || !files || !node) return;
		let url: string | undefined;
		let gone = false;
		const load = () =>
			files.content(file).then(
				(content) => {
					if (gone) return;
					url = address(content, file);
					setShown({ url });
				},
				() => {
					if (!gone) setShown({ away: true });
				},
			);
		const near = new IntersectionObserver(
			(seen) => {
				if (!seen.some((one) => one.isIntersecting)) return;
				near.disconnect();
				load();
			},
			{ rootMargin: "50%" },
		);
		near.observe(node);
		return () => {
			gone = true;
			near.disconnect();
			if (url) URL.revokeObjectURL(url);
		};
	}, [file.id]);
	return [shown, here] as const;
}

/** One file of the conversation, with what can be done with it. `sending` is how much of it has left, out of 100. */
function One({ file, sending }: { file: FileRef; sending: number | undefined }) {
	const say = useWords(all);
	const files = useFiles();
	const [thumbnail, here] = useThumbnail(files, file);
	const [saved, setSaved] = useState(false);
	const [failed, setFailed] = useState<string>();
	const [open, setOpen] = useState(false);
	const picture = isPicture(file);
	const pdf = file.media === "pdf";
	const save = () => {
		setFailed(undefined);
		files?.save(file).then(
			(name) => {
				setSaved(true);
				announce(`${say.saved}: ${name}`);
			},
			() => {
				setFailed(say.notSaved);
				announce(say.notSaved);
			},
		);
	};
	const opens = picture ? thumbnail.url !== undefined : pdf && sending === undefined;
	const wait =
		sending !== undefined
			? `${say.sending} ${sending}%`
			: picture && !thumbnail.url && !thumbnail.away && files
				? say.loading
				: undefined;
	return (
		<div ref={here} className={look.one}>
			<FileTile
				name={file.name}
				bytes={file.bytes}
				picture={picture}
				pdf={pdf}
				large={picture}
				thumbnail={thumbnail.url}
				wait={wait}
				note={failed ?? (thumbnail.away ? say.away : undefined)}
				failed={failed !== undefined}
				saved={saved}
				onOpen={
					files && opens
						? () =>
								picture
									? setOpen(true)
									: files.open(file).catch(() => {
											setFailed(say.notOpened);
											announce(say.notOpened);
										})
						: undefined
				}
				onSave={files && sending === undefined ? save : undefined}
				onShow={() => files?.show(file).catch(() => setSaved(false))}
				onDragOut={files?.drag && sending === undefined ? () => files.drag?.(file).catch(() => {}) : undefined}
			/>
			{thumbnail.url && (
				<Dialog open={open} onClose={() => setOpen(false)} title={file.name}>
					<img className={look.whole} src={thumbnail.url} alt={file.name} draggable={false} />
					<Button onClick={save}>{say.save}</Button>
				</Dialog>
			)}
		</div>
	);
}

/** The files of a message, or the ones an agent hands the person. */
export const Attached = memo(function Attached({
	files,
	mine = false,
	sending,
}: {
	files: readonly FileRef[];
	mine?: boolean;
	sending?: number | undefined;
}) {
	return (
		<div className={mine ? look.mine : look.theirs}>
			{files.map((file) => (
				<One key={file.id} file={file} sending={sending} />
			))}
		</div>
	);
});
