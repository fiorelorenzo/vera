/**
 * How the person gets into their account: the mail, the fingerprints kept on their devices and the recovery codes,
 * changed here. Without an account there is nothing to change.
 */
import {
	type Account,
	type Failure,
	type Passkey,
	account as readAccount,
	passkeys as readPasskeys,
	removePasskey,
	saveFinger,
} from "@vera/client";
import {
	announce,
	Button,
	Confirm,
	List,
	Notice,
	plural,
	Row,
	Skeleton,
	useFormats,
	useWaiting,
	useWords,
	words,
} from "@vera/ui";
import { useCallback, useEffect, useState } from "react";
import { AccountOffer, accountless } from "./account";
import { CodesHere, codesUnseen } from "./Codes";
import { failureOf, failures } from "./failures";
import { useShown } from "./shown";
import look from "./Ways.module.css";

const all = words({
	it: {
		loading: "Carico l'account…",
		retry: "Riprova",
		name: "Nome",
		email: "Email",
		codes: "Codici di recupero",
		left: plural({ one: "{n} da usare", other: "{n} da usare" }),
		none: "non ancora creati",
		fingers: "Impronte",
		finger: "Impronta",
		added: "Salvata il {date}",
		used: "usata il {date}",
		remove: "Togli l'impronta",
		removeTitle: "Togliere questa impronta?",
		removeMore: "Su quel dispositivo si entra di nuovo con la mail.",
		keep: "Annulla",
		take: "Togli",
		removed: "Impronta tolta.",
		unseen: "L'ultima volta non hai confermato di aver salvato i codici di recupero. Creane di nuovi.",
		save: "Usa l'impronta",
		make: "Crea codici",
		held: "Questo dispositivo è nuovo: fino al {date} non si cambia da qui come si entra.",
	},
	en: {
		loading: "Loading your account…",
		retry: "Retry",
		name: "Name",
		email: "Email",
		codes: "Recovery codes",
		left: plural({ one: "{n} left", other: "{n} left" }),
		none: "not made yet",
		fingers: "Fingerprints",
		finger: "Fingerprint",
		added: "Saved on {date}",
		used: "used on {date}",
		remove: "Remove the fingerprint",
		removeTitle: "Remove this fingerprint?",
		removeMore: "On that device you will get in with your mail again.",
		keep: "Cancel",
		take: "Remove",
		removed: "Fingerprint removed.",
		unseen: "Last time you did not confirm you saved the recovery codes. Make new ones.",
		save: "Use your fingerprint",
		make: "Make codes",
		held: "This device is new: until {date} the ways in are not changed from here.",
	},
});

export function Ways({ me }: { me: Account | undefined }) {
	const say = useWords(all);
	const said = useWords(failures);
	const format = useFormats();
	const shown = useShown();
	const [account, setAccount] = useState<Account>();
	const [kept, setKept] = useState<Passkey[]>([]);
	const [failed, setFailed] = useState<Failure>();
	const [opening, setOpening] = useState(false);
	const [removing, setRemoving] = useState<Passkey>();
	const [making, setMaking] = useState(false);
	const reading = useWaiting(!account && !failed);

	const load = useCallback(() => {
		Promise.all([readAccount(), readPasskeys()]).then(
			([read, passkeys]) => {
				setAccount(read);
				setKept(passkeys);
				setFailed(undefined);
			},
			(error) => setFailed(failureOf(error)),
		);
	}, []);
	// Again on coming back from the browser, and when the app hears that the account changed.
	// biome-ignore lint/correctness/useExhaustiveDependencies: another reading of the account reads this one again
	useEffect(() => {
		load();
		addEventListener("focus", load);
		return () => removeEventListener("focus", load);
	}, [load, me]);

	const save = () => {
		setOpening(true);
		setFailed(undefined);
		saveFinger(shown())
			.catch((error) => setFailed(failureOf(error)))
			.finally(() => setOpening(false));
	};
	const remove = (passkey: Passkey) => {
		setRemoving(undefined);
		removePasskey(passkey.id).then(
			() => {
				announce(say.removed);
				load();
			},
			(error) => setFailed(failureOf(error)),
		);
	};

	const closed = account?.held_until ?? null;
	return (
		<div className={look.ways}>
			{failed && (
				<Notice tone="warning" action={{ label: say.retry, icon: "renew", onAct: load }}>
					{said[failed]}
				</Notice>
			)}
			{reading && <Skeleton of="lines" label={say.loading} long={{ action: { label: say.retry, onAct: load } }} />}
			{!reading && account && (
				<dl>
					<dt>{say.name}</dt>
					<dd>{account.name}</dd>
					{account.email && (
						<>
							<dt>{say.email}</dt>
							<dd>{account.email}</dd>
						</>
					)}
					{!accountless(account) && (
						<>
							<dt>{say.codes}</dt>
							<dd>{account.codes_left === null ? say.none : say.left(account.codes_left)}</dd>
						</>
					)}
				</dl>
			)}
			{account && accountless(account) ? (
				<AccountOffer me={account} moment="settings" />
			) : (
				account && (
					<>
						{closed !== null && (
							<Notice tone="warning" icon="lock">
								{say.held.replace("{date}", format.day(closed))}
							</Notice>
						)}
						{!making && codesUnseen(account.id) && <Notice tone="warning">{say.unseen}</Notice>}
						{kept.length > 0 && (
							<div className={look.fingers}>
								<List label={say.fingers}>
									{kept.map((passkey) => (
										<Row
											key={passkey.id}
											title={say.finger}
											detail={
												say.added.replace("{date}", format.date(passkey.made_at)) +
												(passkey.used_at ? ` · ${say.used.replace("{date}", format.date(passkey.used_at))}` : "")
											}
											trailing={
												closed === null && (
													<Button kind="quiet" aria-label={say.remove} onClick={() => setRemoving(passkey)}>
														{say.take}
													</Button>
												)
											}
											below={
												removing?.id === passkey.id ? (
													<Confirm
														question={say.removeTitle}
														yes={say.take}
														no={say.keep}
														onYes={() => remove(passkey)}
														onNo={() => setRemoving(undefined)}
													>
														<p>{say.removeMore}</p>
													</Confirm>
												) : undefined
											}
										/>
									))}
								</List>
							</div>
						)}
						{closed === null && (
							<div className={look.acts}>
								<Button kind="main" busy={opening} data-setting="finger" onClick={save}>
									{say.save}
								</Button>
								{account.email && (
									<Button data-setting="codes" hidden={making} onClick={() => setMaking(true)}>
										{say.make}
									</Button>
								)}
							</div>
						)}
						{making && (
							<CodesHere account={account.id} email={account.email} onClose={() => setMaking(false)} onMade={load} />
						)}
					</>
				)
			)}
		</div>
	);
}
