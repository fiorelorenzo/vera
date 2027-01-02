/**
 * The fingerprint, offered once after the first job, on each device: after "not now" it stays in the settings only.
 */
import { type Account, entrance, saveFinger } from "@vera/client";
import { Button, Dialog, useWords, words } from "@vera/ui";
import { useEffect, useState } from "react";
import { accountless } from "./account";
import look from "./Recovery.module.css";
import { useShown } from "./shown";

const all = words({
	it: {
		title: "Vuoi entrare con l'impronta la prossima volta?",
		more: "Su questo dispositivo, senza codici.",
		yes: "Usa l'impronta",
		no: "Non ora",
	},
	en: {
		title: "Sign in with your fingerprint next time?",
		more: "On this device, with no numbers.",
		yes: "Use your fingerprint",
		no: "Not now",
	},
});

const asked = (me: Account) => `vera.finger.${me.id}`;

export function FingerOffer({ me, done }: { me: Account; done: boolean }) {
	const say = useWords(all);
	const shown = useShown();
	const [open, setOpen] = useState(false);
	// A held device adds no way in; one that kept it already is not asked.
	const due = done && !accountless(me) && me.held_until === null && !localStorage.getItem(asked(me));
	useEffect(() => {
		if (!due) return;
		entrance().then(
			(door) => {
				if (door.finger) localStorage.setItem(asked(me), "kept");
				else setOpen(true);
			},
			() => {},
		);
	}, [due, me]);
	const answer = (how: "kept" | "not_now") => {
		localStorage.setItem(asked(me), how);
		setOpen(false);
		// What did not work here is offered again in the settings.
		if (how === "kept") saveFinger(shown()).catch(() => {});
	};
	return (
		<section>
			<Dialog open={open} onClose={() => answer("not_now")} title={say.title}>
				<p tabIndex={-1} data-autofocus>
					{say.more}
				</p>
				<div className={look.choice}>
					<Button kind="quiet" onClick={() => answer("not_now")}>
						{say.no}
					</Button>
					<Button kind="main" onClick={() => answer("kept")}>
						{say.yes}
					</Button>
				</div>
			</Dialog>
		</section>
	);
}
