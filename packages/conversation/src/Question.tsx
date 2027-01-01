import type { Query, Reply, RequestId } from "@vera/client";
import { Button, Check, ChoiceCards, Field, Panel, plural, useWords, words } from "@vera/ui";
import { useEffect, useId, useState } from "react";
import { useLive } from "./context";
import look from "./Request.module.css";

const all = words({
	it: {
		title: plural({ one: "{n} domanda per te", other: "{n} domande per te" }),
		advised: "consigliata",
		other: "Oppure scrivi la tua risposta",
		confirm: plural({ one: "Conferma la risposta", other: "Conferma le risposte" }),
		leave: "Lascia senza risposta",
		missing: "Rispondi a ogni domanda per confermare.",
		onWay: "Invio della risposta…",
		offline: "La risposta parte quando torna la connessione.",
		refused: "La risposta non è stata accettata. Riprova.",
		notSaved: "La risposta non è stata salvata sul dispositivo. Riprova.",
	},
	en: {
		title: plural({ one: "{n} question for you", other: "{n} questions for you" }),
		advised: "advised",
		other: "Or write your own answer",
		confirm: plural({ one: "Confirm the answer", other: "Confirm the answers" }),
		leave: "Leave without an answer",
		missing: "Answer every question to confirm.",
		onWay: "Sending the answer…",
		offline: "The answer leaves when the connection is back.",
		refused: "The answer was not accepted. Try again.",
		notSaved: "The answer was not saved on the device. Try again.",
	},
});

type Draft = { chosen: string[]; other: string };

/** The advised option is chosen from the start. */
const start = (query: Query): Draft => {
	const advised = query.recommended === null ? undefined : query.options[query.recommended]?.label;
	return { chosen: advised === undefined ? [] : [advised], other: "" };
};

/** Questions with options, the advised one selected with its reason, and an answer of one's own. */
export function QuestionCard({ request, questions }: { request: RequestId; questions: readonly Query[] }) {
	const say = useWords(all);
	const live = useLive();
	const named = useId();
	const [drafts, setDrafts] = useState<Record<string, Draft>>({});
	const [pressed, setPressed] = useState(false);
	const [notSaved, setNotSaved] = useState(false);
	const onWay = live.sending.has(request);
	const refused = live.refused.has(request);
	useEffect(() => {
		if (refused) setPressed(false);
	}, [refused]);
	const busy = onWay || pressed;
	const of = (query: Query) => drafts[query.id] ?? start(query);
	const set = (query: Query, draft: Draft) => setDrafts((was) => ({ ...was, [query.id]: draft }));
	const complete = questions.every((query) => of(query).chosen.length > 0 || of(query).other.trim() !== "");

	const send = (doing: () => Promise<void>) => {
		if (busy) return;
		setPressed(true);
		setNotSaved(false);
		doing().catch(() => {
			setPressed(false);
			setNotSaved(true);
		});
	};
	const confirm = () => {
		if (!complete) return;
		const replies: Reply[] = questions.map((query) => {
			const draft = of(query);
			return { id: query.id, chosen: draft.chosen, other: draft.other.trim() || null };
		});
		send(() => live.actions.answer(request, replies));
	};

	return (
		<div data-request={request}>
			<Panel
				namedBy={named}
				stacked
				title={say.title(questions.length)}
				foot={
					<>
						<Button
							kind="quiet"
							aria-disabled={busy || undefined}
							onClick={() => send(() => live.actions.leave(request))}
						>
							{say.leave}
						</Button>
						<Button kind="main" aria-disabled={busy || !complete || undefined} onClick={confirm}>
							{say.confirm(questions.length)}
						</Button>
					</>
				}
			>
				<span id={named} className="unseen">
					{questions[0]?.text}
				</span>
				{questions.map((query, at) => {
					const draft = of(query);
					const detail = (description: string | null, index: number) =>
						[index === query.recommended ? say.advised : undefined, description].filter(Boolean).join(". ");
					return (
						<div key={query.id} className={look.query}>
							{query.multi ? (
								<fieldset>
									<legend>{query.text}</legend>
									{query.options.map((option, index) => (
										<Check
											key={option.label}
											label={option.label}
											detail={detail(option.description, index)}
											checked={draft.chosen.includes(option.label)}
											onChange={(checked) =>
												set(query, {
													...draft,
													chosen: checked
														? [...draft.chosen, option.label]
														: draft.chosen.filter((label) => label !== option.label),
												})
											}
										/>
									))}
								</fieldset>
							) : query.options.length ? (
								<ChoiceCards
									label={query.text}
									options={query.options.map((option, index) => ({
										value: option.label,
										label: option.label,
										detail: detail(option.description, index),
									}))}
									value={draft.chosen[0]}
									onChange={(label) => set(query, { chosen: [label], other: "" })}
								/>
							) : (
								<p>{query.text}</p>
							)}
							<Field
								label={say.other}
								name={`other-${at}`}
								value={draft.other}
								// One answer of one's own takes the place of the option.
								onChange={(other) => set(query, { chosen: query.multi || !other ? draft.chosen : [], other })}
							/>
						</div>
					);
				})}
				{!complete && <p className={look.why}>{say.missing}</p>}
				<p role="status" className={look.why}>
					{onWay ? (live.offline ? say.offline : say.onWay) : ""}
					{refused ? say.refused : ""}
					{notSaved ? say.notSaved : ""}
				</p>
			</Panel>
		</div>
	);
}
