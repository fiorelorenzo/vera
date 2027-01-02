/**
 * Recovery codes, made inside the app: six numbers to the account's mailbox prove that its person is there, then the
 * codes are shown once. Whoever has no mailbox any more gets back in with one of them.
 */
import { askCodes, type Failure, makeCodes } from "@vera/client";
import { announce, Button, CodeField, Dialog, IconButton, Notice, useWords, Waiting, words } from "@vera/ui";
import { useEffect, useState } from "react";
import look from "./Codes.module.css";
import { failureOf, failures } from "./failures";

const all = words({
	it: {
		title: "Codici di recupero",
		sending: "Ti mando 6 numeri per confermare che sei tu",
		sentTo: "Abbiamo mandato 6 numeri a {email}",
		numbers: "I 6 numeri",
		keep: "Conserva questi codici: ognuno vale una volta, per rientrare se perdi la mail. Li vedi solo ora.",
		copy: "Copia",
		copied: "Copiati",
		done: "Fatto",
		resend: "Rimanda",
		retry: "Riprova",
	},
	en: {
		title: "Recovery codes",
		sending: "Sending you 6 numbers to confirm it is you",
		sentTo: "We sent 6 numbers to {email}",
		numbers: "The 6 numbers",
		keep: "Keep these codes: each works once, to get back in if you lose your mailbox. You see them only now.",
		copy: "Copy",
		copied: "Copied",
		done: "Done",
		resend: "Send again",
		retry: "Retry",
	},
});

export function CodesDialog({
	open,
	email,
	onClose,
	onMade,
}: {
	open: boolean;
	email: string;
	onClose(): void;
	/** New codes were made. */
	onMade(): void;
}) {
	const say = useWords(all);
	return (
		<Dialog open={open} onClose={onClose} title={say.title}>
			{open && <Making email={email} onClose={onClose} onMade={onMade} />}
		</Dialog>
	);
}

/** From the numbers to the codes, once for each time the dialog opens. */
function Making({ email, onClose, onMade }: { email: string; onClose(): void; onMade(): void }) {
	const say = useWords(all);
	const said = useWords(failures);
	const [sent, setSent] = useState(false);
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<Failure>();
	const [codes, setCodes] = useState<string[]>();

	const send = () => {
		setFailed(undefined);
		setTyped("");
		askCodes().then(
			() => setSent(true),
			(error) => setFailed(failureOf(error)),
		);
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: sent once, when the dialog opens
	useEffect(send, []);

	const type = (value: string) => {
		setTyped(value);
		setFailed(undefined);
		if (value.length !== 6) return;
		setBusy(true);
		makeCodes(value)
			.then(
				(made) => {
					setCodes(made);
					onMade();
				},
				(error) => setFailed(failureOf(error)),
			)
			.finally(() => setBusy(false));
	};

	if (codes) {
		const copy = () =>
			navigator.clipboard.writeText(codes.join("\n")).then(
				() => announce(say.copied),
				() => announce(said.failed),
			);
		return (
			<div className={look.codes}>
				<p>{say.keep}</p>
				<ol>
					{codes.map((code) => (
						<li key={code}>{code}</li>
					))}
				</ol>
				<div className={look.choice}>
					<IconButton icon="copy" label={say.copy} onClick={copy} />
					<Button kind="main" data-autofocus onClick={onClose}>
						{say.done}
					</Button>
				</div>
			</div>
		);
	}
	const numbers = failed === "wrong_numbers" || failed === "numbers_over";
	return (
		<div className={look.codes}>
			{sent ? (
				<>
					<p>{say.sentTo.replace("{email}", email)}</p>
					<CodeField
						label={say.numbers}
						value={typed}
						onChange={type}
						busy={busy}
						error={numbers ? said[failed] : undefined}
						autoFocus
					/>
				</>
			) : (
				!failed && <Waiting>{say.sending}</Waiting>
			)}
			{failed && !numbers && <Notice tone="warning">{said[failed]}</Notice>}
			{(failed || sent) && (
				<div className={look.choice}>
					<Button kind="quiet" onClick={send}>
						{say.resend}
					</Button>
					{failed && !numbers && typed.length === 6 && (
						<Button kind="main" busy={busy} onClick={() => type(typed)}>
							{say.retry}
						</Button>
					)}
				</div>
			)}
		</div>
	);
}
