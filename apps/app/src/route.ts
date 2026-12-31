import type { ConversationId } from "@vera/client";
import { useCallback, useEffect, useState } from "react";

const read = () => (history.state as { talk?: ConversationId } | null)?.talk ?? null;

// A page loaded again with a question on show keeps that step in the history, and nothing shows it: leave it.
if ((history.state as { asking?: boolean } | null)?.asking) history.back();

/**
 * Which conversation is open, kept in the history of the page, so that the back button and gesture of a phone close it.
 * There is never more than one step: going from a conversation to another takes its place.
 */
export function useRoute() {
	const [talk, setTalk] = useState(read);
	useEffect(() => {
		const moved = () => setTalk(read());
		addEventListener("popstate", moved);
		return () => removeEventListener("popstate", moved);
	}, []);
	const open = useCallback((id: ConversationId) => {
		if (read()) history.replaceState({ talk: id }, "");
		else history.pushState({ talk: id }, "");
		setTalk(id);
	}, []);
	const close = useCallback(() => {
		if (!read()) return;
		// A question about an address still on its way out of the history: asked twice at once the browser would step
		// back once, so this step waits for that one.
		if ((history.state as { asking?: boolean }).asking)
			addEventListener("popstate", () => history.back(), { once: true });
		else history.back();
	}, []);
	return { talk, open, close };
}
