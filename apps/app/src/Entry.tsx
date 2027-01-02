import { type Access, watchAccess } from "@vera/client";
import { useWaiting } from "@vera/ui";
import { useEffect, useState } from "react";
import { App } from "./App";
import { OPENING, Opening } from "./Opening";
import type { Outside } from "./SignIn";
import { ANSWER_MS, Stopped } from "./Stopped";
import { Welcome } from "./Welcome";

/** What is on the screen depends first on whether somebody is signed in on this device. */
export function Entry() {
	const [access, setAccess] = useState<Access>();
	const [broken, setBroken] = useState(false);
	/** Getting in on one's own machine is also the yes to that computer working for the person. */
	const [connect, setConnect] = useState(false);
	useEffect(() => watchAccess(setAccess, () => setBroken(true)), []);
	useEffect(() => {
		if (access) return;
		const timer = window.setTimeout(() => setBroken(true), ANSWER_MS);
		return () => window.clearTimeout(timer);
	}, [access]);
	// Nothing of whoever was here stays in the history for whoever comes next.
	const signedOut = access?.is === "signed_out";
	useEffect(() => {
		if (signedOut) history.replaceState(null, "");
	}, [signedOut]);

	const opening = useWaiting(!access, OPENING);
	// Only the app has a second wait, which goes on from this one.
	if (access && access.is !== "signed_in") OPENING.since = undefined;

	// Who comes in from the browser is greeted on the way: the screen stays a moment over Today, and leaves.
	const [last, setLast] = useState<Outside>();
	const [arriving, setArriving] = useState(false);
	const outside = access && access.is !== "signed_in" && access.is !== "stopped" ? access : undefined;
	if (outside && outside !== last) {
		setLast(outside);
		setArriving(false);
	}
	if (access?.is === "signed_in" && last && !arriving) {
		// On one's own machine the press goes from signed out straight to in.
		if ((last.is !== "signed_out" || connect) && !matchMedia("(prefers-reduced-motion: reduce)").matches)
			setArriving(true);
		else setLast(undefined);
	}

	if (broken) return <Stopped why="broken" />;
	if (!access) return opening ? <Opening /> : null;
	if (access.is === "stopped") return <Stopped why={access.problem} />;
	const greeted = outside ?? (arriving ? last : undefined);
	return (
		<>
			{access.is === "signed_in" && <App connectNow={connect} />}
			{greeted && (
				<Welcome
					access={greeted}
					arriving={arriving && !outside}
					onArrived={() => {
						setArriving(false);
						setLast(undefined);
					}}
					onEntering={setConnect}
				/>
			)}
		</>
	);
}
