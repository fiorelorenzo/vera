import { approveComputer, type Failure, type JoinAsking, lookComputer, refuseComputer } from "@vera/client";
import { announce, Button, Field, Notice, useFormats, useWords, words } from "@vera/ui";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { failureOf, failures } from "./failures";
import look from "./Join.module.css";

const all = words({
	it: {
		title: "Collega un computer",
		how: "Scrivi il codice che il computer mostra.",
		code: "Codice del computer",
		look: "Cerca",
		wrong: "Codice non valido o scaduto. Controllalo sul computer, o chiedine uno nuovo.",
		asks: "chiede di collegarsi",
		from: "Da",
		at: "Quando",
		only: "Nome e sistema li dichiara il computer. Fallo entrare solo se il codice è sullo schermo di un computer tuo e l'hai chiesto tu, adesso.",
		seen: "Visto dal server",
		closed: "La richiesta non è più aperta: guarda in «I tuoi computer».",
		yes: "Fallo entrare",
		no: "No",
		in: "è collegato.",
		refused: "non è entrato.",
		system: "Sistema",
		open: "Su questo computer manca la protezione: Vera chiederà conferma ogni volta, prima di ogni comando e modifica.",
	},
	en: {
		title: "Connect a computer",
		how: "Type the code the computer shows.",
		code: "The computer's code",
		look: "Find",
		wrong: "The code is not valid or has expired. Check it on the computer, or ask for a new one.",
		asks: "asks to be let in",
		from: "From",
		at: "When",
		only: "The computer states its own name and system. Let it in only if the code is on the screen of a computer of yours and you asked for this just now.",
		seen: "Seen by the server",
		closed: "The request is not open any more: look in “Your computers”.",
		yes: "Let it in",
		no: "No",
		in: "is connected.",
		refused: "was not let in.",
		system: "System",
		open: "This computer lacks the protection: Vera will ask each time, before every command and change.",
	},
});

/** A computer that shows a code: type it, see what asks, and say yes or no. */
export function Join() {
	const say = useWords(all);
	const said = useWords(failures);
	const format = useFormats();
	const [code, setCode] = useState("");
	const [asking, setAsking] = useState<JoinAsking>();
	const [joined, setJoined] = useState<string>();
	const [failed, setFailed] = useState<Failure>();
	const [busy, setBusy] = useState(false);
	/** "No" came after the request was over, one way or the other. */
	const [closed, setClosed] = useState(false);
	const answer = useRef<HTMLHeadingElement>(null);
	useEffect(() => {
		if (asking) answer.current?.focus();
	}, [asking]);

	const wrong = failed === "expired" ? say.wrong : undefined;
	const find = async (event: FormEvent) => {
		event.preventDefault();
		if (!code.trim() || busy) return;
		setBusy(true);
		setFailed(undefined);
		setJoined(undefined);
		setClosed(false);
		try {
			setAsking(await lookComputer(code.trim()));
		} catch (error) {
			const why = failureOf(error);
			setFailed(why);
			announce(why === "expired" ? say.wrong : said[why]);
		}
		setBusy(false);
	};
	const refuse = async (asking: JoinAsking) => {
		setBusy(true);
		setFailed(undefined);
		try {
			await refuseComputer(asking.request);
			announce(`${asking.name} ${say.refused}`);
			setAsking(undefined);
			setCode("");
		} catch (error) {
			const why = failureOf(error);
			if (why === "expired") {
				setClosed(true);
				announce(say.closed);
				setAsking(undefined);
				setCode("");
			} else setFailed(why);
		}
		setBusy(false);
	};
	const approve = async (asking: JoinAsking) => {
		setBusy(true);
		try {
			const { name } = await approveComputer(asking.request);
			setJoined(name);
			setCode("");
			announce(`${name} ${say.in}`);
		} catch (error) {
			setFailed(failureOf(error));
		}
		setAsking(undefined);
		setBusy(false);
	};

	return (
		<section className={look.join} aria-labelledby="join">
			<h3 id="join">{say.title}</h3>
			{asking ? (
				<div className={look.asking}>
					<h4 ref={answer} tabIndex={-1}>
						<strong>{asking.name}</strong> {say.asks}
					</h4>
					{asking.system && (
						<dl>
							<dt>{say.system}</dt>
							<dd>{asking.system}</dd>
						</dl>
					)}
					<p className={look.seen}>{say.seen}</p>
					<dl>
						<dt>{say.from}</dt>
						<dd>{asking.address}</dd>
						<dt>{say.at}</dt>
						<dd>{format.dateTime(asking.asked_at)}</dd>
					</dl>
					{asking.missing && <Notice tone="warning">{say.open}</Notice>}
					<p>{say.only}</p>
					<div className={look.choice}>
						<Button disabled={busy} onClick={() => refuse(asking)}>
							{say.no}
						</Button>
						<Button kind="main" busy={busy} onClick={() => approve(asking)}>
							{say.yes}
						</Button>
					</div>
				</div>
			) : (
				<form onSubmit={find}>
					<p>{say.how}</p>
					<Field
						label={say.code}
						value={code}
						onChange={setCode}
						autoCapitalize="characters"
						spellCheck={false}
						error={wrong}
						end={
							<Button type="submit" busy={busy}>
								{say.look}
							</Button>
						}
					/>
				</form>
			)}
			{failed && !wrong && <Notice tone="warning">{said[failed]}</Notice>}
			{closed && <Notice tone="warning">{say.closed}</Notice>}
			{joined && <Notice tone="warning" icon="check">{`${joined} ${say.in}`}</Notice>}
		</section>
	);
}
