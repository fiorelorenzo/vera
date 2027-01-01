import { type Access, watchAccess } from "@vera/client";
import { useEffect, useState } from "react";
import { App } from "./App";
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

	if (broken) return <Stopped why="broken" />;
	if (!access) return null;
	switch (access.is) {
		case "signed_in":
			return <App />;
		case "stopped":
			return <Stopped why={access.problem} />;
		default:
			return <SignIn access={access} />;
	}
}
