let region: HTMLElement | undefined;
let pending: number | undefined;

/**
 * Says a text to whoever does not see the screen, without moving the focus. A screen calls it for what is news; what
 * is merely on the screen is read when it is reached. There is one region for the whole page, because screen readers
 * often skip a region that arrives already filled.
 */
export function announce(text: string): void {
	if (!region) {
		region = document.createElement("p");
		region.className = "unseen";
		region.setAttribute("role", "status");
	}
	const said = region;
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
			said.textContent = text;
		}, 100);
	});
}
