/**
 * Somebody let in on their own machine has no account: what they go without is said where it matters, and an account is
 * proposed there once something makes one.
 */
import type { Account } from "@vera/client";
import { Button, useWords, words } from "@vera/ui";
import { createContext, useContext, useEffect, useState } from "react";
import look from "./account.module.css";

const all = words({
	it: {
		without:
			"Senza account Vera vive solo su questo computer: non la trovi dal telefono o da altri computer, non puoi invitare nessuno e, se perdi il computer, perdi anche le chat.",
		make: "Crea un account",
		later: "Non ora",
	},
	en: {
		without:
			"Without an account, Vera lives on this computer only: not on your phone or other computers, nobody can be invited, and if the computer is lost, so are your chats.",
		make: "Create an account",
		later: "Not now",
	},
});

/**
 * What makes an account for whoever has none, keeping their person and their chats. Nothing yet: its screens are being
 * drawn, and where nothing makes one no button asks for it.
 */
export const AccountWay = createContext<(() => void) | null>(null);

/** No passkey and no outside account: only this computer lets them in. */
export const accountless = (me: Account) => me.passkeys === 0 && !me.outside?.joined;

/** How long somebody uses Vera before an account is proposed by itself. */
const DAYS = 3 * 24 * 60 * 60 * 1000;

/** Kept per account on this device: since when Vera is used, and which proposals were put aside. */
const key = (what: string, me: Account) => `vera.account-${what}.${me.id}`;

/**
 * `settings` always offers it. `devices`, where another device is looked for, and `days`, after the first days of use,
 * propose it once each, with "not now".
 */
export function AccountOffer({ me, moment }: { me: Account | undefined; moment: "settings" | "devices" | "days" }) {
	const say = useWords(all);
	const make = useContext(AccountWay);
	const [aside, setAside] = useState(false);
	const none = !!me && accountless(me);
	useEffect(() => {
		if (none && moment === "days" && !localStorage.getItem(key("since", me))) {
			localStorage.setItem(key("since", me), String(Date.now()));
		}
	}, [none, moment, me]);
	if (!none) return null;
	const put = moment !== "settings" && (aside || !!localStorage.getItem(key(moment, me)));
	const since = Number(localStorage.getItem(key("since", me)) ?? Date.now());
	const proposed = !!make && !put && (moment !== "days" || Date.now() - since >= DAYS);
	// Where it is looked for, what is missing is said whether or not anything is proposed.
	if (!proposed && moment === "days") return null;
	return (
		<div className={look.offer}>
			<p>{say.without}</p>
			{proposed && (
				<div className={look.choice}>
					{moment !== "settings" && (
						<Button
							kind="quiet"
							onClick={() => {
								localStorage.setItem(key(moment, me), "aside");
								setAside(true);
							}}
						>
							{say.later}
						</Button>
					)}
					<Button kind="main" onClick={make}>
						{say.make}
					</Button>
				</div>
			)}
		</div>
	);
}
