/* What a screen reader sends in place of a finger, as react-aria of Adobe tells them apart. */

const android = () => /Android/i.test(navigator.userAgent);

/** A press with no finger behind it. TalkBack's double tap looks like a mouse of no pressure. */
export function isVirtualPointer(pointer: globalThis.PointerEvent): boolean {
	if (!android()) return pointer.width === 0 && pointer.height === 0;
	return (
		pointer.width === 1 &&
		pointer.height === 1 &&
		pointer.pressure === 0 &&
		pointer.detail === 0 &&
		pointer.pointerType === "mouse"
	);
}

/** A click that no press made: a screen reader, or the keyboard where the key was left to click. */
export function isVirtualClick(click: globalThis.MouseEvent): boolean {
	const type = "pointerType" in click ? click.pointerType : undefined;
	if (type === "" && click.isTrusted) return true;
	if (android() && type) return click.buttons === 1;
	return click.detail === 0;
}

/** The pointer is no longer over the element that holds it. */
export function isOutside(event: { currentTarget: Element; clientX: number; clientY: number }): boolean {
	const box = event.currentTarget.getBoundingClientRect();
	return event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
}

let tabbed = false;
if (typeof document !== "undefined") {
	document.addEventListener("keydown", (event) => (tabbed = event.key === "Tab"), true);
	document.addEventListener("pointerdown", () => (tabbed = false), true);
}

/**
 * Whether the focus is moving because the person pressed Tab. A focus that a screen gives, as a dialog to its close
 * button or a conversation to its field, is not one they went looking for.
 */
export const fromTab = () => tabbed;
