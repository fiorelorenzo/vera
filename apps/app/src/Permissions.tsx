import { type Permissions as Defaults, permissions, setPermissions } from "@vera/client";
import { Segmented, Skeleton, useWaiting, useWords, words } from "@vera/ui";
import { useCallback, useEffect, useState } from "react";
import look from "./Permissions.module.css";
import { Rules } from "./Rules";

const all = words({
	it: {
		start: "Le conversazioni nuove partono in",
		auto: "Auto",
		yolo: "Yolo",
		ask: "Chiedi",
		yoloMeans:
			"L'agente non chiede, salvo per pagare, scrivere ad altri o pubblicare. Dove scrivono anche altri si parte in Auto.",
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
		yoloMeans:
			"The agent does not ask, except to pay, write to others or publish. Where others write too, Auto is used.",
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
	return (
		<div className={look.permissions}>
			<p aria-hidden="true">{say.start}</p>
			<Segmented
				label={say.start}
				options={[
					{ value: "auto", label: say.auto },
					{ value: "yolo", label: say.yolo },
					{ value: "ask", label: say.ask },
				]}
				value={defaults.mode}
				onChange={(mode) => save({ mode })}
			/>
			{defaults.mode === "yolo" && <p>{say.yoloMeans}</p>}
			{defaults.mode !== "ask" && <p>{say[`${defaults.mode}Risk`]}</p>}
			<p role="status">{problem ? say[problem] : ""}</p>
			<Rules />
		</div>
	);
}
