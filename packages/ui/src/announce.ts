let region: HTMLElement | undefined;

/**
 * Says a text to whoever does not see the screen, without moving the focus. A screen calls it for what is news; what
 * is merely on the screen is read when it is reached. There is one region for the whole page, because screen readers
 * often skip a region that arrives already filled.
 */
export function announce(text: string): void {
	if (!region?.isConnected) {
		region = document.createElement("p");
		region.className = "unseen";
		region.setAttribute("role", "status");
		document.body.append(region);
	}
	const said = region;
	// Emptied first, so that the same words twice are read twice; filled later, so that a new region is listened to.
	said.textContent = "";
	window.setTimeout(() => {
		said.textContent = text;
	}, 100);
}
