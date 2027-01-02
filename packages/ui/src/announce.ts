let region: HTMLElement | undefined;
let pending: number | undefined;
/** What is about to be said: the latest news, and the latest wait that began. */
let news = "";
let wait = "";

/**
 * Says a text to whoever does not see the screen, without moving the focus. A screen calls it for what is news; what
 * is merely on the screen is read when it is reached. There is one region for the whole page, because screen readers
 * often skip a region that arrives already filled.
 *
 * News takes the place of news not yet said, as a note that changes under a field does. What says that something is
 * being waited for is said beside it: a result that comes with a wait takes nothing from it.
 */
export function announce(text: string, ofWait = false): void {
	if (!region) {
		region = document.createElement("p");
		region.className = "unseen";
		region.setAttribute("role", "status");
	}
	const said = region;
	if (ofWait) wait = text;
	else news = text;
	// Emptied first, so that the same words twice are read twice.
	said.textContent = "";
	window.clearTimeout(pending);
	// Once the screen has drawn what comes of the same action: a dialog may have opened or closed by then.
	pending = window.setTimeout(() => {
		// Behind an open dialog the page cannot be reached, so the region goes inside the one on top.
		const open = document.querySelectorAll("dialog[open]");
		const where = open[open.length - 1] ?? document.body;
		if (said.parentElement !== where) where.append(said);
		// Filled later, so that a region that has just arrived is listened to.
		pending = window.setTimeout(() => {
			// The same words once.
			said.textContent = [...new Set([news, wait])].filter(Boolean).join(" ");
			news = wait = "";
		}, 100);
	});
}
