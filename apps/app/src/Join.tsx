import { approveComputer, type Failure, type JoinAsking, lookComputer, refuseComputer } from "@vera/client";
import { announce, Field, IconButton, Notice, useWords, words } from "@vera/ui";
import { type FormEvent, useState } from "react";
import { Asking } from "./Asking";
import { failureOf, failures } from "./failures";
import look from "./Join.module.css";

const all = words({
	it: {
		title: "Collega un computer",
		how: "Scrivi il codice che il computer mostra.",
		code: "Codice del computer",
		look: "Cerca",
		wrong: "Codice non valido o scaduto. Controllalo sul computer, o chiedine uno nuovo.",
		only: "Nome e sistema li dichiara il computer. Fallo entrare solo se il codice è sullo schermo di un computer tuo e l'hai chiesto tu, adesso.",
		closed: "La richiesta non è più aperta: guarda in «I tuoi computer».",
		yes: "Fallo entrare",
		no: "No",
		in: "è collegato.",
		refused: "non è entrato.",
	},
	en: {
		title: "Connect a computer",
		how: "Type the code the computer shows.",
		code: "The computer's code",
		look: "Find",
		wrong: "The code is not valid or has expired. Check it on the computer, or ask for a new one.",
		only: "The computer states its own name and system. Let it in only if the code is on the screen of a computer of yours and you asked for this just now.",
		closed: "The request is not open any more: look in “Your computers”.",
		yes: "Let it in",
		no: "No",
		in: "is connected.",
		refused: "was not let in.",
	},
});

/** A computer that shows a code: type it, see what asks, and say yes or no. */
export function Join() {
	const say = useWords(all);
	const said = useWords(failures);
	const [code, setCode] = useState("");
	const [asking, setAsking] = useState<JoinAsking>();
	const [joined, setJoined] = useState<string>();
	const [failed, setFailed] = useState<Failure>();
	/** What is going on: the code being looked up, or the yes or no being said. */
	const [busy, setBusy] = useState<"look" | "yes" | "no">();
	/** "No" came after the request was over, one way or the other. */
	const [closed, setClosed] = useState(false);
	const wrong = failed === "expired" ? say.wrong : undefined;
	const find = async (event: FormEvent) => {
		event.preventDefault();
		if (!code.trim() || busy) return;
		setBusy("look");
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
		setBusy(undefined);
	};
	const refuse = async (asking: JoinAsking) => {
		setBusy("no");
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
		setBusy(undefined);
	};
	const approve = async (asking: JoinAsking) => {
		setBusy("yes");
		try {
			const { name } = await approveComputer(asking.request);
			setJoined(name);
			setCode("");
			announce(`${name} ${say.in}`);
		} catch (error) {
			setFailed(failureOf(error));
		}
		setAsking(undefined);
		setBusy(undefined);
	};

	return (
		<section className={look.join} aria-labelledby="join">
			<h3 id="join">{say.title}</h3>
			{asking ? (
				<Asking
					asking={asking}
					yes={say.yes}
					no={say.no}
					busy={busy === "look" ? undefined : busy}
					onYes={() => approve(asking)}
					onNo={() => refuse(asking)}
					level={4}
				>
					{say.only}
				</Asking>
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
						end={<IconButton type="submit" icon="forward" label={say.look} busy={busy === "look"} />}
					/>
				</form>
			)}
			{failed && !wrong && <Notice tone="warning">{said[failed]}</Notice>}
			{closed && <Notice tone="warning">{say.closed}</Notice>}
			{joined && <Notice tone="warning" icon="check">{`${joined} ${say.in}`}</Notice>}
		</section>
	);
}
