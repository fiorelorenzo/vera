import { type About, about } from "@vera/client";
import { useWords, words } from "@vera/ui";
import { useEffect, useState } from "react";
import look from "./App.module.css";

const all = words({
	it: { nothing: "Ancora nessuna conversazione", broken: "Il cuore dell'app non risponde", version: "Versione" },
	en: { nothing: "No conversations yet", broken: "The core of the app does not answer", version: "Version" },
});

export function App() {
	const say = useWords(all);
	const [core, setCore] = useState<About | "broken">();
	useEffect(() => {
		about().then(setCore, () => setCore("broken"));
	}, []);
	return (
		<main className={look.page}>
			<h1>Vera</h1>
			<p>{say.nothing}</p>
			{core && (
				<footer role={core === "broken" ? "alert" : undefined}>
					{core === "broken" ? say.broken : `${say.version} ${core.version}`}
				</footer>
			)}
		</main>
	);
}
