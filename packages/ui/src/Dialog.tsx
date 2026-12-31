import { type ReactNode, useEffect, useId, useRef } from "react";
import { IconButton } from "./Button";
import look from "./Dialog.module.css";
import { useWords, words } from "./language";

const all = words({ it: { close: "Chiudi" }, en: { close: "Close" } });

/**
 * Something to decide before going on: in the middle of a large screen, a sheet from the bottom of a phone. Escape, the
 * close button and a tap outside close it, and the focus goes back where it was. The element inside marked
 * `data-autofocus` has the focus when it opens, otherwise the close button.
 */
export function Dialog({
	open,
	onClose,
	title,
	children,
}: {
	open: boolean;
	onClose(): void;
	title: string;
	children: ReactNode;
}) {
	const say = useWords(all);
	const id = useId();
	const dialog = useRef<HTMLDialogElement>(null);
	/** The press began outside, so what ends outside is a tap and not a selection dragged out. */
	const outside = useRef(false);

	useEffect(() => {
		const node = dialog.current;
		if (!open || !node) return;
		const before = document.activeElement as HTMLElement | null;
		node.showModal();
		// React's own autoFocus runs while the dialog is still closed.
		node.querySelector<HTMLElement>("[data-autofocus]")?.focus();
		return () => {
			node.close();
			// Older Safari does not give the focus back by itself.
			before?.focus();
		};
	}, [open]);

	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: the click outside has its key, Escape, from the element itself
		<dialog
			ref={dialog}
			className={look.dialog}
			aria-labelledby={id}
			// Escape: the owner closes it, at once. Left to the browser, its "closed" comes late, and a dialog asked for
			// again in between would not open.
			onCancel={(event) => {
				if (event.target !== event.currentTarget) return;
				event.preventDefault();
				onClose();
			}}
			// The browser can still close it without asking, on a second Escape.
			onClose={(event) => open && !event.currentTarget.open && onClose()}
			onPointerDown={(event) => {
				outside.current = event.target === event.currentTarget;
			}}
			onClick={(event) => {
				if (outside.current && event.target === event.currentTarget) onClose();
				outside.current = false;
			}}
		>
			{open && (
				<div className={look.inside}>
					<header>
						<h2 id={id}>{title}</h2>
						<IconButton icon="close" label={say.close} onClick={onClose} />
					</header>
					{children}
				</div>
			)}
		</dialog>
	);
}
