import { type Permissions as Defaults, permissions, setPermissions } from "@vera/client";
import { ChoiceCards, Skeleton, useWaiting, useWords, words } from "@vera/ui";
import { useCallback, useEffect, useState } from "react";
import look from "./Permissions.module.css";
import { Rules } from "./Rules";

const all = words({
	it: {
		start: "Le conversazioni nuove partono in",
		auto: "Auto",
		yolo: "Yolo",
		ask: "Chiedi",
		autoMeans: "L'agente va avanti da solo e ti chiede quando c'è un rischio.",
		yoloMeans: "Non chiede, salvo per pagare, scrivere ad altri o pubblicare.",
		askMeans: "Aspetta il tuo sì prima di ogni comando e modifica.",
		shared: "Dove scrivono anche altri si parte in Auto.",
		autoRisk: "Riduce il rischio, non è una garanzia: un invio nascosto negli script di un progetto può passare.",
		yoloRisk: "Non è una garanzia. Usalo su progetti tuoi, non su codice di sconosciuti.",
		reading: "Leggo le scelte…",
		retry: "Riprova",
		failed: "Non salvato: serve la connessione.",
		unread: "Queste scelte si leggono quando c'è la connessione.",
	},
	en: {
		start: "New conversations start in",
		auto: "Auto",
		yolo: "Yolo",
		ask: "Ask",
		autoMeans: "The agent goes on by itself and asks you when there is a risk.",
		yoloMeans: "It does not ask, except to pay, write to others or publish.",
		askMeans: "It waits for your yes before every command and change.",
		shared: "Where others write too, Auto is used.",
		autoRisk: "It lowers the risk and is no guarantee: a send hidden in a project's scripts can pass.",
		yoloRisk: "This is no guarantee. Use it on your own projects, not on code from strangers.",
		reading: "Reading your choices…",
		retry: "Retry",
		failed: "Not saved: a connection is needed.",
		unread: "These choices are read when there is a connection.",
	},
});

/** What new conversations take. */
export function Permissions() {
	const say = useWords(all);
	const [defaults, setDefaults] = useState<Defaults>();
	const [problem, setProblem] = useState<"unread" | "failed">();

	const load = useCallback(() => {
		setProblem(undefined);
		permissions().then(setDefaults, () => setProblem("unread"));
	}, []);
	useEffect(load, [load]);
	const reading = useWaiting(!defaults && !problem);

	// The line that says why is there before it has anything to say, so that it is heard when it does. The shape stays
	// its least time also when the choices arrive a moment after it came up.
	if (reading || !defaults)
		return (
			<>
				{reading && <Skeleton of="lines" label={say.reading} long={{ action: { label: say.retry, onAct: load } }} />}
				<p role="status">{problem && !reading ? say[problem] : ""}</p>
			</>
		);

	const save = (chosen: Defaults) => {
		const before = defaults;
		setDefaults(chosen);
		setProblem(undefined);
		setPermissions(chosen).catch(() => {
			setDefaults(before);
			setProblem("failed");
		});
	};
	// A section for each thing decided here, so that what comes after has its own.
	return (
		<section className={look.permissions}>
			<ChoiceCards
				label={say.start}
				options={(["auto", "yolo", "ask"] as const).map((mode) => ({
					value: mode,
					label: say[mode],
					detail: say[`${mode}Means`],
					setting: mode,
				}))}
				value={defaults.mode}
				onChange={(mode) => save({ mode })}
			/>
			{defaults.mode === "yolo" && <p>{say.shared}</p>}
			{defaults.mode !== "ask" && <p>{say[`${defaults.mode}Risk`]}</p>}
			<p role="status">{problem ? say[problem] : ""}</p>
			<Rules />
		</section>
	);
}
