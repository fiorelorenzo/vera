import { type Held, Skeleton, useWords, words } from "@vera/ui";
import look from "./App.module.css";

const all = words({
	it: { opening: "Apro Vera…", retry: "Riprova" },
	en: { opening: "Opening Vera…", retry: "Retry" },
});

/** One wait for the whole start, though it has two parts: who is here, and then what they have. */
export const OPENING: Held = {};

/** How long the start takes before it is said that it is long: sooner than a core that never answers is given up. */
const LONG_OPENING_MS = 4000;

/** The app before there is anything to show in it. Not a `main`: that is the app, once it is here. */
export function Opening() {
	const say = useWords(all);
	return (
		<div className={look.opening}>
			<Skeleton
				of="page"
				label={say.opening}
				long={{ after: LONG_OPENING_MS, action: { label: say.retry, onAct: () => location.reload() } }}
			/>
		</div>
	);
}
