import { type DragEvent, useId } from "react";
import { IconButton } from "./Button";
import { Dots } from "./Dots";
import look from "./FileTile.module.css";
import { useFormats } from "./formats";
import { Icon } from "./Icon";
import { useWords, words } from "./language";

const all = words({
	it: {
		open: "Apri",
		remove: "Togli",
		save: "Salva",
		show: "Mostra nella cartella",
		picture: "Immagine",
	},
	en: {
		open: "Open",
		remove: "Remove",
		save: "Save",
		show: "Show in folder",
		picture: "Picture",
	},
});

/**
 * One file: in a field before it leaves, or in a conversation. A picture is drawn when `thumbnail` is there, and large
 * with `large`. What can be done with it is what it is given: open, save, show once saved, take away, drag out.
 */
export function FileTile({
	name,
	bytes,
	picture = false,
	pdf = false,
	thumbnail,
	large = false,
	wait,
	note,
	failed = false,
	saved = false,
	onOpen,
	onSave,
	onShow,
	onRemove,
	onDragOut,
}: {
	name: string;
	bytes: number;
	picture?: boolean;
	pdf?: boolean;
	thumbnail?: string | undefined;
	large?: boolean;
	/** Something is on its way: what is said of it, as how much has left. */
	wait?: string | undefined;
	/** What is to be known of it besides its size. */
	note?: string | undefined;
	failed?: boolean;
	saved?: boolean;
	onOpen?: (() => void) | undefined;
	onSave?: (() => void) | undefined;
	onShow?: (() => void) | undefined;
	onRemove?: (() => void) | undefined;
	/** The system's drag is started by whoever knows where the file is. */
	onDragOut?: (() => void) | undefined;
}) {
	const say = useWords(all);
	const formats = useFormats();
	const about = useId();
	const kind = picture ? say.picture : pdf ? "PDF" : undefined;
	const size = formats.size(bytes);
	const detail = note ?? (kind ? `${kind} · ${size}` : size);
	const drag = onDragOut && {
		draggable: true,
		onDragStart: (event: DragEvent) => {
			event.preventDefault();
			onDragOut();
		},
	};
	const drawn = large && thumbnail !== undefined;
	const face = thumbnail ? (
		// Never dragged as the page's own picture: what leaves is the file.
		<img className={drawn ? look.picture : look.thumbnail} src={thumbnail} alt="" draggable={false} />
	) : (
		<span className={look.icon}>{wait === undefined ? <Icon name="file" /> : <Dots />}</span>
	);
	const about_ = (
		<span className={look.words}>
			{/* Cut short where there is no room, and whole under the pointer. */}
			<span className={look.name} title={name}>
				{/* The end of a long name is always seen: it says what a file is, and must not be hidden. */}
				{name.length > 24 ? (
					<>
						<span className={look.stem}>{name.slice(0, -10)}</span>
						<span className={look.ending}>{name.slice(-10)}</span>
					</>
				) : (
					name
				)}
			</span>
			<span id={about} className={failed ? look.failed : look.detail}>
				{detail}
				{wait !== undefined && (
					<>
						{wait && " · "}
						{wait} {thumbnail && <Dots />}
					</>
				)}
			</span>
		</span>
	);
	return (
		<div className={drawn ? look.large : look.tile} data-file="" data-wait-of={wait === undefined ? undefined : ""}>
			{onOpen ? (
				<button
					type="button"
					className={drawn ? look.frame : look.open}
					// With words in it, it is named by them after what it does: what is seen is part of what is heard.
					{...(drawn ? { "aria-label": `${say.open} ${name}`, "aria-describedby": about } : {})}
					onClick={onOpen}
					{...drag}
				>
					{!drawn && <span className="unseen">{say.open} </span>}
					{face}
					{!drawn && about_}
				</button>
			) : (
				<div className={drawn ? look.frame : look.open} {...drag}>
					{face}
					{!drawn && about_}
				</div>
			)}
			{/* Under a picture drawn large, beside what can be done with it. */}
			{drawn && about_}
			{onSave && !saved && <IconButton icon="save" label={`${say.save} ${name}`} tip={say.save} onClick={onSave} />}
			{saved && onShow && <IconButton icon="check" label={`${say.show}: ${name}`} tip={say.show} onClick={onShow} />}
			{onRemove && <IconButton icon="close" label={`${say.remove} ${name}`} tip={say.remove} onClick={onRemove} />}
		</div>
	);
}
