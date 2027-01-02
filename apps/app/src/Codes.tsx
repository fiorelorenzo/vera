/**
 * Recovery codes, made inside the app: six numbers to the account's mailbox prove that its person is there, then the
 * codes are shown once. Whoever has no mailbox any more gets back in with one of them.
 */
import { askCodes, type Failure, makeCodes } from "@vera/client";
import { announce, Button, CodeField, Dialog, IconButton, Inline, Notice, useWords, Waiting, words } from "@vera/ui";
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
		close: "Annulla",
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
		close: "Cancel",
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
	// Codes being made replace the old ones, and codes made are shown only once: neither is left by chance.
	const [kept, setKept] = useState(false);
	const close = () => {
		setKept(false);
		onClose();
	};
	return (
		<Dialog open={open} onClose={close} title={say.title} kept={kept}>
			{open && <Making email={email} onClose={close} onMade={onMade} onKept={setKept} />}
		</Dialog>
	);
}

/** The same in the row of the account's page, where nothing is put over it. */
export function CodesHere({ email, onClose, onMade }: { email: string; onClose(): void; onMade(): void }) {
	const say = useWords(all);
	const [kept, setKept] = useState(false);
	// Escape does not throw away codes by chance, and does not leave the page with them on it either.
	return (
		<Inline label={say.title} onLeave={() => !kept && onClose()} className={look.here ?? ""}>
			<h3>{say.title}</h3>
			<Making email={email} onClose={onClose} onMade={onMade} onKept={setKept} />
			{!kept && (
				<Button kind="quiet" onClick={onClose}>
					{say.close}
				</Button>
			)}
		</Inline>
	);
}

/** From the numbers to the codes, once for each time it is opened. */
function Making({
	email,
	onClose,
	onMade,
	onKept,
}: {
	email: string;
	onClose(): void;
	onMade(): void;
	onKept(kept: boolean): void;
}) {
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
		onKept(true);
		makeCodes(value)
			.then(
				(made) => {
					setCodes(made);
					onMade();
				},
				(error) => {
					onKept(false);
					setFailed(failureOf(error));
				},
			)
			.finally(() => setBusy(false));
	};

	const numbers = failed === "wrong_numbers" || failed === "numbers_over";
	const why = numbers ? said[failed] : undefined;
	useEffect(() => {
		if (why) announce(why);
	}, [why]);

	if (codes) {
		const copy = () =>
			navigator.clipboard.writeText(codes.join("\n")).then(
				() => announce(say.copied),
				() => announce(said.failed),
			);
		return (
			<div className={look.codes} data-keeps>
				<p>{say.keep}</p>
				<ol>
					{codes.map((code) => (
						<li key={code}>{code}</li>
					))}
				</ol>
				<div className={look.choice}>
					<IconButton icon="copy" label={say.copy} onClick={copy} />
					{/* biome-ignore lint/a11y/noAutofocus: what was typed in is gone, and the focus comes here */}
					<Button kind="main" autoFocus data-autofocus onClick={onClose}>
						{say.done}
					</Button>
				</div>
			</div>
		);
	}
	return (
		<div className={look.codes}>
			{sent ? (
				<>
					<p>{say.sentTo.replace("{email}", email)}</p>
					<CodeField label={say.numbers} value={typed} onChange={type} busy={busy} error={why} autoFocus />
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
