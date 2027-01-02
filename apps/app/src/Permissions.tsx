import { type PermissionSettings, permissions, setPermissions } from "@vera/client";
import { Icon, Menu, Segmented, Skeleton, useWaiting, useWords, words } from "@vera/ui";
import { useCallback, useEffect, useState } from "react";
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
		judge: "Who checks in Auto and Yolo",
		automatic: "Automatic: a small fast model",
		reading: "Reading your choices…",
		retry: "Retry",
		failed: "Not saved: a connection is needed.",
		unread: "These choices are read when there is a connection.",
	},
});

/** What new conversations take. */
export function Permissions() {
	const say = useWords(all);
	const [settings, setSettings] = useState<PermissionSettings>();
	const [problem, setProblem] = useState<"unread" | "failed">();

	const load = useCallback(() => {
		setProblem(undefined);
		permissions().then(setSettings, () => setProblem("unread"));
	}, []);
	useEffect(load, [load]);
	const reading = useWaiting(!settings && !problem);

	// The line that says why is there before it has anything to say, so that it is heard when it does. The shape stays
	// its least time also when the choices arrive a moment after it came up.
	if (reading || !settings)
		return (
			<>
				{reading && <Skeleton of="lines" label={say.reading} long={{ action: { label: say.retry, onAct: load } }} />}
				<p role="status">{problem && !reading ? say[problem] : ""}</p>
			</>
		);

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
	// The one chosen stays among them when its account is gone.
	const judges = defaults.model && !models.includes(defaults.model) ? [defaults.model, ...models] : models;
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
			<p className={look.judge} aria-hidden="true">
				{say.judge}
			</p>
			<Menu
				label={say.judge}
				items={[null, ...judges].map((model) => ({
					id: model ?? "",
					label: model ?? say.automatic,
					checked: model === defaults.model,
					onSelect: () => save({ ...defaults, model }),
				}))}
				trigger={(button) => (
					<button
						{...button}
						type="button"
						className={look.who}
						aria-label={`${say.judge}: ${defaults.model ?? say.automatic}`}
					>
						<span>{defaults.model ?? say.automatic}</span>
						<Icon name="chevron" />
					</button>
				)}
			/>
			<p role="status">{problem ? say[problem] : ""}</p>
		</div>
	);
}
