import { type ComponentProps, type ReactNode, useEffect, useId, useRef, useState } from "react";
import look from "./Menu.module.css";

export type MenuItem = {
	id: string;
	label: string;
	detail?: string;
	art?: ReactNode;
	/** Set in a menu where one item is the chosen one. */
	checked?: boolean;
	onSelect(): void;
};

/** A few actions or choices behind a button. Arrows move, Escape closes and gives the button back the focus. */
export function Menu({
	label,
	items,
	trigger,
	up = false,
	end = false,
}: {
	label: string;
	items: readonly MenuItem[];
	/** The button that opens it, which takes what the menu hands it. */
	trigger(button: ComponentProps<"button">): ReactNode;
	/** Opens above the button, as at the bottom of the screen. */
	up?: boolean;
	/** Lines up with the right side of the button, as at the right of the screen. */
	end?: boolean;
}) {
	const id = useId();
	const [open, setOpen] = useState(false);
	const button = useRef<HTMLButtonElement>(null);
	const list = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!open) return;
		const chosen = list.current?.querySelector<HTMLElement>('[aria-checked="true"]');
		(chosen ?? list.current?.querySelector("button"))?.focus();
	}, [open]);

	const close = () => {
		button.current?.focus();
		setOpen(false);
	};
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: it only watches the focus leave its children
		<div
			className={look.menu}
			// Safari does not focus a clicked button: without this the menu would lose the focus before the click lands.
			onMouseDown={(event) => event.preventDefault()}
			onBlur={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
			}}
		>
			{trigger({
				ref: button,
				"aria-haspopup": "menu",
				"aria-expanded": open,
				"aria-controls": open ? id : undefined,
				onClick: () => (open ? close() : setOpen(true)),
			})}
			{open && (
				<div
					ref={list}
					id={id}
					role="menu"
					tabIndex={-1}
					aria-label={label}
					className={look.list}
					data-up={up || undefined}
					data-end={end || undefined}
					onKeyDown={(event) => {
						const buttons = [...event.currentTarget.querySelectorAll<HTMLElement>("button")];
						const at = buttons.indexOf(document.activeElement as HTMLElement);
						const to = {
							ArrowDown: at + 1,
							ArrowUp: at - 1,
							Home: 0,
							End: buttons.length - 1,
						}[event.key];
						if (to !== undefined) {
							event.preventDefault();
							buttons.at(to % buttons.length)?.focus();
						} else if (event.key === "Escape") {
							// A menu in a dialog closes alone.
							event.preventDefault();
							event.stopPropagation();
							close();
						} else if (event.key === "Tab") close();
					}}
				>
					{items.map((item) => (
						<button
							key={item.id}
							type="button"
							{...(item.checked === undefined
								? { role: "menuitem" }
								: { role: "menuitemradio", "aria-checked": item.checked })}
							tabIndex={-1}
							onClick={() => {
								close();
								item.onSelect();
							}}
						>
							{item.art}
							<span>
								{item.label}
								{item.detail && <small>{item.detail}</small>}
							</span>
						</button>
					))}
				</div>
			)}
		</div>
	);
}
