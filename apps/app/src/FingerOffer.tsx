/**
 * The fingerprint, offered once after the first job, on each device: after "not now" it stays in the settings only.
 */
import { type Account, entrance, type Failure, saveFinger } from "@vera/client";
import { Button, Dialog, Notice, useWords, words } from "@vera/ui";
import { useEffect, useState } from "react";
import { accountless } from "./account";
import { failureOf, failures } from "./failures";
import look from "./Recovery.module.css";
import { useShown } from "./shown";

const all = words({
	it: {
		title: "Vuoi entrare con l'impronta la prossima volta?",
		see: "Vedi",
		more: "Su questo dispositivo, senza codici.",
		yes: "Usa l'impronta",
		no: "Non ora",
	},
	en: {
		title: "Sign in with your fingerprint next time?",
		see: "See it",
		more: "On this device, with no numbers.",
		yes: "Use your fingerprint",
		no: "Not now",
	},
});

const asked = (me: Account) => `vera.finger.${me.id}`;

/** A line until the person answers: the question opens only when they ask to see it, so it takes no key of theirs. */
export function FingerOffer({ me, done }: { me: Account; done: boolean }) {
	const say = useWords(all);
	const said = useWords(failures);
	const shown = useShown();
	const [offered, setOffered] = useState(false);
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<Failure>();
	// A held device adds no way in; one that kept it already is not asked.
	const due = done && !accountless(me) && me.held_until === null && !localStorage.getItem(asked(me));
	useEffect(() => {
		if (!due) return;
		entrance().then(
			(door) => {
				if (door.finger) localStorage.setItem(asked(me), "kept");
				else setOffered(true);
			},
			() => {},
		);
	}, [due, me]);
	const answered = (how: "kept" | "not_now") => {
		localStorage.setItem(asked(me), how);
		setOpen(false);
		setOffered(false);
	};
	const save = () => {
		setBusy(true);
		setFailed(undefined);
		saveFinger(shown())
			.then(
				() => answered("kept"),
				(error) => setFailed(failureOf(error)),
			)
			.finally(() => setBusy(false));
	};
	if (!offered) return null;
	return (
		<>
			<Notice tone="warning" icon="finger" action={{ label: say.see, onAct: () => setOpen(true) }}>
				{say.title}
			</Notice>
			<section>
				<Dialog open={open} onClose={() => setOpen(false)} title={say.title}>
					<p tabIndex={-1} data-autofocus>
						{say.more}
					</p>
					{failed && <Notice tone="warning">{said[failed]}</Notice>}
					<div className={look.choice}>
						<Button kind="main" busy={busy} onClick={save}>
							{say.yes}
						</Button>
						<Button kind="quiet" onClick={() => answered("not_now")}>
							{say.no}
						</Button>
					</div>
				</Dialog>
			</section>
		</>
	);
}
