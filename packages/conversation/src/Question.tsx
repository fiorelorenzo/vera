import type { Query, Reply, RequestId } from "@vera/client";
import { Button, Check, ChoiceCards, Dots, Field, Panel, plural, useWords, words } from "@vera/ui";
import { type MouseEvent, useEffect, useId, useRef, useState } from "react";
import { useLive } from "./context";
import { focused } from "./focus";
import look from "./Request.module.css";
import { useStill } from "./still";

const all = words({
	it: {
		title: plural({ one: "{n} domanda per te", other: "{n} domande per te" }),
		otherTitle: plural({ one: "{n} domanda", other: "{n} domande" }),
		advised: "consigliata",
		other: "Oppure scrivi la tua risposta",
		confirm: "Conferma",
		leave: "Non rispondere",
		missing: "Rispondi a ogni domanda per confermare.",
		theirs: "Risponde chi ha avviato il lavoro.",
		early: "La scheda si era appena mossa: premi di nuovo.",
		onWay: "Invio della risposta…",
		offline: "La risposta parte quando torna la connessione.",
		refused: "La risposta non è stata accettata. Riprova.",
		notSaved: "La risposta non è stata salvata sul dispositivo. Riprova.",
	},
	en: {
		title: plural({ one: "{n} question for you", other: "{n} questions for you" }),
		otherTitle: plural({ one: "{n} question", other: "{n} questions" }),
		advised: "advised",
		other: "Or write your own answer",
		confirm: "Confirm",
		leave: "Don't answer",
		missing: "Answer every question to confirm.",
		theirs: "Who gave the work answers.",
		early: "The card had just moved: press again.",
		onWay: "Sending the answer…",
		offline: "The answer leaves when the connection is back.",
		refused: "The answer was not accepted. Try again.",
		notSaved: "The answer was not saved on the device. Try again.",
	},
});

/** `own` when the last thing the person did was to write: what they wrote then takes the place of one option. */
type Draft = { chosen: string[]; other: string; own: boolean };

/* What was begun and not confirmed stays while the app runs, also when the card is drawn again. */
const kept = new Map<RequestId, Record<string, Draft>>();

/** The advised option is chosen from the start. */
const start = (query: Query): Draft => {
	const advised = query.recommended === null ? undefined : query.options[query.recommended]?.label;
	return { chosen: advised === undefined ? [] : [advised], other: "", own: false };
};

/** Questions with options, the advised one selected with its reason, and an answer of one's own. */
export function QuestionCard({ request, questions }: { request: RequestId; questions: readonly Query[] }) {
	const say = useWords(all);
	const live = useLive();
	const named = useId();
	const [drafts, setDrafts] = useState<Record<string, Draft>>(() => kept.get(request) ?? {});
	const [pressed, setPressed] = useState(false);
	/** Which of the two was pressed, which is the one that carries the mark of the wait. */
	const [chose, setChose] = useState<"leave" | "confirm">();
	const [notSaved, setNotSaved] = useState(false);
	const card = useRef<HTMLDivElement>(null);
	const still = useStill(card);
	const onWay = live.sending.has(request);
	const refusal = live.refused.get(request);
	useEffect(() => {
		if (onWay || refusal) setPressed(false);
	}, [onWay, refusal]);
	const busy = onWay || pressed;
	const of = (query: Query) => drafts[query.id] ?? start(query);
	const set = (query: Query, draft: Draft) =>
		setDrafts((was) => {
			const next = { ...was, [query.id]: draft };
			kept.set(request, next);
			return next;
		});
	/** One's own words, where they are what answers. */
	const written = (query: Query) => {
		const draft = of(query);
		return query.multi || draft.own || !draft.chosen.length ? draft.other.trim() : "";
	};
	const picked = (query: Query) => (!query.multi && written(query) ? [] : of(query).chosen);
	const complete = questions.every((query) => picked(query).length > 0 || written(query) !== "");

	const send = (which: "leave" | "confirm", doing: () => Promise<void>) => {
		if (busy) return;
		setPressed(true);
		setChose(which);
		setNotSaved(false);
		card.current?.dispatchEvent(new CustomEvent("vera-answered", { bubbles: true }));
		doing().catch(() => {
			setPressed(false);
			setNotSaved(true);
		});
	};
	const confirm = (event: MouseEvent) => {
		if (!complete || !still.accepts(event)) return;
		const replies: Reply[] = questions.map((query) => ({
			id: query.id,
			chosen: picked(query),
			other: written(query) || null,
		}));
		send("confirm", () => live.actions.answer(request, replies));
	};

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: not a control, it only watches where a press begins and who has the focus
		<div
			ref={card}
			data-request={request}
			data-waiting=""
			tabIndex={-1}
			onFocus={() => {
				focused.request = request;
			}}
			onPointerDownCapture={still.onPointerDownCapture}
		>
			<Panel
				namedBy={named}
				title={live.yours ? say.title(questions.length) : say.otherTitle(questions.length)}
				foot={
					live.yours && (
						<>
							<Button
								kind="quiet"
								busy={busy && chose === "leave"}
								aria-disabled={busy || undefined}
								onClick={(event) => {
									if (still.accepts(event)) send("leave", () => live.actions.leave(request));
								}}
							>
								{say.leave}
							</Button>
							<Button
								kind="main"
								busy={busy && chose === "confirm"}
								aria-disabled={busy || !complete || undefined}
								onClick={confirm}
							>
								{say.confirm}
							</Button>
						</>
					)
				}
			>
				<span id={named} className="unseen">
					{questions[0]?.text}
				</span>
				{questions.map((asked, at) => {
					// A model may give the same option twice: it is one answer.
					const query = {
						...asked,
						options: asked.options.filter(
							(option, index) => asked.options.findIndex((other) => other.label === option.label) === index,
						),
					};
					const draft = of(query);
					const detail = (description: string | null, index: number) =>
						[index === query.recommended ? say.advised : undefined, description].filter(Boolean).join(". ");
					// A colleague reads what is asked and what is offered, as text: there is nothing of theirs to choose.
					if (!live.yours)
						return (
							<div key={query.id} className={look.query} data-query="">
								<p>{query.text}</p>
								<ul>
									{query.options.map((option, index) => (
										<li key={option.label}>
											{[option.label, detail(option.description, index)].filter(Boolean).join(": ")}
										</li>
									))}
								</ul>
							</div>
						);
					return (
						<div key={query.id} className={look.query} data-query="">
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
									value={picked(query)[0]}
									onChange={(label) => set(query, { chosen: [label], other: draft.other, own: false })}
								/>
							) : (
								<p>{query.text}</p>
							)}
							<Field
								label={say.other}
								name={`other-${at}`}
								value={draft.other}
								onChange={(other) => set(query, { chosen: draft.chosen, other, own: other !== "" })}
							/>
						</div>
					);
				})}
				{!live.yours && <p className={look.why}>{say.theirs}</p>}
				{live.yours && !complete && <p className={look.why}>{say.missing}</p>}
				<p role="status" className={look.why}>
					{still.early ? say.early : ""}
					{onWay ? (live.offline ? say.offline : say.onWay) : ""}
					{/* Where a button was pressed here, the mark is on it. */}
					{onWay && !chose && (
						<>
							{" "}
							<Dots />
						</>
					)}
					{refusal ? say.refused : ""}
					{notSaved ? say.notSaved : ""}
				</p>
			</Panel>
		</div>
	);
}
