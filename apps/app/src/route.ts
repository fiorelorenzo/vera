import type { AgentId, ConversationId, SpaceId } from "@vera/client";
import { useCallback, useEffect, useState } from "react";

export type SettingsPage = "models" | "devices" | "ways" | "permissions" | "licences";

/** What is in view: a conversation, the chat with an agent, a new job, a new agent, or with none of them Today. */
export type Where = {
	talk?: ConversationId;
	agent?: AgentId;
	fresh?: boolean;
	/** An agent is being made. */
	making?: boolean;
	/** The chat a new job was asked from. */
	origin?: ConversationId;
};

type Step =
	| (Where & {
			/** The list of jobs is over it, where there is no room for it beside. */
			jobs?: boolean;
			/** Settings are on show: the page chosen, or the list of pages. `deep` when the list is a step of its own.
			 * `team` is whose yes the person was sent to. */
			settings?: { page: SettingsPage | null; deep: boolean; team?: SpaceId };
			/** A question about an address is on show, which has a step of the history to itself. */
			asking?: boolean;
			/** What the job changed is on show, beside the conversation or in its place. */
			review?: boolean;
	  })
	| null;

const step = () => history.state as Step;
const read = () => ({
	talk: step()?.talk,
	agent: step()?.agent,
	fresh: step()?.fresh,
	origin: step()?.origin,
	making: step()?.making,
	jobs: step()?.jobs,
	settings: step()?.settings,
	review: step()?.review,
});
const where = (): Where => {
	const { talk, agent, fresh, origin, making } = step() ?? {};
	return {
		...(talk ? { talk } : {}),
		...(agent ? { agent } : {}),
		...(fresh ? { fresh } : {}),
		...(origin ? { origin } : {}),
		...(making ? { making } : {}),
	};
};
const away = () =>
	!!(step()?.talk || step()?.agent || step()?.fresh || step()?.making || step()?.jobs || step()?.review);

// A page loaded again with a question on show keeps that step in the history, and nothing shows it: leave it.
if (step()?.asking) history.back();

/** The step of the history that nothing leads away from, while there is one, and who is told of a press that tried. */
let held: { step: Step; refused(): void } | undefined;

/** Keeps the person where they are, whatever is pressed, the system's back included, until what is returned is called. */
export function holdRoute(refused: () => void): () => void {
	const hold = { step: step(), refused };
	held = hold;
	return () => {
		if (held === hold) held = undefined;
	};
}

/** Whether somebody holds the person where they are: then the press is said to have led nowhere. */
const refusing = () => {
	held?.refused();
	return !!held;
};

/**
 * Where the person is, kept in the history of the page, so that the back button and gesture of a phone go back. Of
 * what is in view there is never more than one step over Today: going from one to another takes its place. The list of
 * jobs and settings are steps over it, and a page of settings another.
 */
export function useRoute() {
	const [route, setRoute] = useState(read);
	useEffect(() => {
		const moved = () => {
			// The browser has gone already: the step is put back on top.
			if (held) history.pushState(held.step, "");
			held?.refused();
			setRoute(read());
		};
		addEventListener("popstate", moved);
		return () => removeEventListener("popstate", moved);
	}, []);
	const go = useCallback((next: Step, push: boolean) => {
		if (refusing()) return;
		if (push) history.pushState(next, "");
		else history.replaceState(next, "");
		setRoute(read());
	}, []);
	const open = useCallback((to: Where) => go(to, !away()), [go]);
	const close = useCallback(() => {
		if (!away() || refusing()) return;
		// A question about an address still on its way out of the history: asked twice at once the browser would step
		// back once, so this step waits for that one.
		if (step()?.asking) addEventListener("popstate", () => history.back(), { once: true });
		else history.back();
	}, []);
	const openJobs = useCallback(() => {
		if (!step()?.jobs) go({ ...where(), jobs: true }, true);
	}, [go]);
	// One step over where the person was, on the page asked for, so that back returns there. Asked for again from inside,
	// it takes that step's place: back never goes from settings to settings that look the same.
	const openSettings = useCallback(
		(page: SettingsPage | null = null, team?: SpaceId) => {
			const now = step()?.settings;
			const settings = { page, deep: !!now?.deep, ...(team ? { team } : {}) };
			go({ ...where(), settings }, !now);
		},
		[go],
	);
	/** From the list or a page to a page. `push` where the list was all there was, so that back comes to it. */
	const openPage = useCallback(
		(page: SettingsPage, push: boolean) => {
			const now = step();
			if (!now?.settings) return;
			const left = push && !now.settings.page;
			go({ ...now, settings: { page, deep: left || now.settings.deep } }, left);
		},
		[go],
	);
	const openModels = useCallback((team?: SpaceId) => openSettings("models", team), [openSettings]);
	const closeSettings = useCallback(() => {
		const settings = step()?.settings;
		if (settings && !refusing()) history.go(settings.deep ? -2 : -1);
	}, []);
	// A step of its own, so that back closes it.
	const openReview = useCallback(() => {
		if (!step()?.review) go({ ...where(), review: true }, true);
	}, [go]);
	const closeReview = useCallback(() => {
		if (step()?.review) history.back();
	}, []);
	return {
		...route,
		open,
		close,
		openJobs,
		openSettings,
		openPage,
		openModels,
		closeSettings,
		openReview,
		closeReview,
	};
}
