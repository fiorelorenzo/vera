/** The key held for the frame's shortcuts. On a Mac, Option writes characters in a field, so it is Command there. */
const MAC = navigator.platform.startsWith("Mac");

/** As `aria-keyshortcuts` names it, and as it is said to a person. */
export const KEY = MAC ? "Meta" : "Alt";
export const shortcut = (key: string | number) => (MAC ? `⌘${key}` : `Alt+${key}`);

/** Whether only that key is held. AltGr, which counts as Ctrl with Alt, is left to writing. */
export const held = (event: KeyboardEvent) =>
	(MAC ? event.metaKey && !event.altKey : event.altKey && !event.metaKey) && !event.ctrlKey && !event.shiftKey;
