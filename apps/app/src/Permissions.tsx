import { type PermissionSettings, permissions, setPermissions } from "@vera/client";
import { Segmented, useWords, words } from "@vera/ui";
import { useEffect, useId, useState } from "react";
import look from "./Permissions.module.css";

const all = words({
	it: {
		start: "Le conversazioni nuove partono in",
		auto: "Auto",
		ask: "Chiedi",
		judge: "Chi controlla in Auto",
		automatic: "Automatico: un modello piccolo e veloce",
		failed: "Non salvato: serve la connessione.",
		unread: "Queste scelte si leggono quando c'è la connessione.",
	},
	en: {
		start: "New conversations start in",
		auto: "Auto",
		ask: "Ask",
		judge: "Who checks in Auto",
		automatic: "Automatic: a small fast model",
		failed: "Not saved: a connection is needed.",
		unread: "These choices are read when there is a connection.",
	},
});

/** What new conversations take. Yolo is not among them: it is turned on in one conversation at a time. */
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
					{ value: "ask", label: say.ask },
				]}
				value={defaults.mode === "ask" ? "ask" : "auto"}
				onChange={(mode) => save({ ...defaults, mode })}
			/>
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
