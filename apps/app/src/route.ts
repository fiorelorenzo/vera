import type { ConversationId, SpaceId } from "@vera/client";
import { useCallback, useEffect, useState } from "react";

export type SettingsPage = "models" | "devices" | "ways";

type Step = {
	talk?: ConversationId;
	/** Settings are on show: the page chosen, or the list of pages. `deep` when the list is a step of its own. `team`
	 * is whose yes the person was sent to. */
	settings?: { page: SettingsPage | null; deep: boolean; team?: SpaceId };
	/** A new agent is being made, a step over where the person was. */
	making?: boolean;
	/** A question about an address is on show, which has a step of the history to itself. */
	asking?: boolean;
} | null;

const step = () => history.state as Step;
const read = () => ({ talk: step()?.talk ?? null, settings: step()?.settings, making: step()?.making ?? false });

// A page loaded again with a question on show keeps that step in the history, and nothing shows it: leave it.
if (step()?.asking) history.back();

/**
 * Where the person is, kept in the history of the page, so that the back button and gesture of a phone go back. Of
 * conversations there is never more than one step: going from one to another takes its place. Settings are a step
 * over it, and a page of theirs another.
 */
export function useRoute() {
	const [route, setRoute] = useState(read);
	useEffect(() => {
		const moved = () => setRoute(read());
		addEventListener("popstate", moved);
		return () => removeEventListener("popstate", moved);
	}, []);
	const go = useCallback((next: Step, push: boolean) => {
		if (push) history.pushState(next, "");
		else history.replaceState(next, "");
		setRoute(read());
	}, []);
	const open = useCallback((talk: ConversationId) => go({ talk }, !step()?.talk), [go]);
	const close = useCallback(() => {
		if (!step()?.talk) return;
		// A question about an address still on its way out of the history: asked twice at once the browser would step
		// back once, so this step waits for that one.
		if (step()?.asking) addEventListener("popstate", () => history.back(), { once: true });
		else history.back();
	}, []);
	const openSettings = useCallback(() => {
		const talk = step()?.talk;
		go({ ...(talk ? { talk } : {}), settings: { page: null, deep: false } }, true);
	}, [go]);
	const openPage = useCallback(
		(page: SettingsPage) => {
			const now = step();
			if (!now?.settings) return;
			const first = !now.settings.page;
			go({ ...now, settings: { page, deep: first || now.settings.deep } }, first);
		},
		[go],
	);
	// One step over where the person was, so that back returns there.
	const openModels = useCallback(
		(team?: SpaceId) => {
			const talk = step()?.talk;
			const settings = { page: "models" as const, deep: false, ...(team ? { team } : {}) };
			go({ ...(talk ? { talk } : {}), settings }, true);
		},
		[go],
	);
	const openNewAgent = useCallback(() => {
		const talk = step()?.talk;
		go({ ...(talk ? { talk } : {}), making: true }, true);
	}, [go]);
	/** The agent is made: to where a conversation with it starts. */
	const made = useCallback(() => go({}, false), [go]);
	const closeSettings = useCallback(() => {
		const settings = step()?.settings;
		if (settings) history.go(settings.deep ? -2 : -1);
	}, []);
	return { ...route, open, close, openSettings, openPage, openModels, openNewAgent, made, closeSettings };
}
