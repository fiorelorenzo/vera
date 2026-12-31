import type { ConversationId } from "@vera/client";
import { useCallback, useEffect, useState } from "react";

const read = () => (history.state as { talk?: ConversationId } | null)?.talk ?? null;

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
		if (read()) history.back();
	}, []);
	return { talk, open, close };
}
