import { type Access, watchAccess } from "@vera/client";
import { useWaiting } from "@vera/ui";
import { useEffect, useState } from "react";
import { App } from "./App";
import { OPENING, Opening } from "./Opening";
import { SignIn } from "./SignIn";
import { ANSWER_MS, Stopped } from "./Stopped";

/** What is on the screen depends first on whether somebody is signed in on this device. */
export function Entry() {
	const [access, setAccess] = useState<Access>();
	const [broken, setBroken] = useState(false);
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

	if (broken) return <Stopped why="broken" />;
	if (!access) return opening ? <Opening /> : null;
	switch (access.is) {
		case "signed_in":
			return <App />;
		case "stopped":
			return <Stopped why={access.problem} />;
		default:
			return <SignIn access={access} />;
	}
}
