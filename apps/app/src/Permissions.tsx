import { type PermissionSettings, permissions, setPermissions } from "@vera/client";
import { Segmented, useWords, words } from "@vera/ui";
import { useEffect, useId, useState } from "react";
import look from "./Permissions.module.css";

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
		judge: "Chi controlla in Auto e Yolo",
		automatic: "Automatico: un modello piccolo e veloce",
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
		judge: "Who checks in Auto and Yolo",
		automatic: "Automatic: a small fast model",
		failed: "Not saved: a connection is needed.",
		unread: "These choices are read when there is a connection.",
	},
});

/** What new conversations take. */
export function Permissions() {
	const say = useWords(all);
	const judge = useId();
	const [settings, setSettings] = useState<PermissionSettings>();
	const [problem, setProblem] = useState<"unread" | "failed">();

	useEffect(() => {
		permissions().then(setSettings, () => setProblem("unread"));
	}, []);

	if (!settings) return <p role="status">{problem ? say[problem] : ""}</p>;

	const save = (defaults: PermissionSettings["defaults"]) => {
		const before = settings;
		setSettings({ ...settings, defaults });
		setProblem(undefined);
		setPermissions(defaults).catch(() => {
			setSettings(before);
			setProblem("failed");
		});
	};
	const { defaults, models } = settings;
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
				onChange={(mode) => save({ ...defaults, mode })}
			/>
			{defaults.mode === "yolo" && <p>{say.yoloMeans}</p>}
			{defaults.mode !== "ask" && <p>{say[`${defaults.mode}Risk`]}</p>}
			<label htmlFor={judge}>{say.judge}</label>
			<select
				id={judge}
				value={defaults.model ?? ""}
				onChange={(event) => save({ ...defaults, model: event.target.value || null })}
			>
				<option value="">{say.automatic}</option>
				{defaults.model && !models.includes(defaults.model) && <option value={defaults.model}>{defaults.model}</option>}
				{models.map((model) => (
					<option key={model} value={model}>
						{model}
					</option>
				))}
			</select>
			<p role="status">{problem ? say[problem] : ""}</p>
		</div>
	);
}
