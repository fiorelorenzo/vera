import { type Account, type Failure, openWays, account as readAccount } from "@vera/client";
import { Button, Icon, Notice, plural, Skeleton, useWaiting, useWords, words } from "@vera/ui";
import { useCallback, useEffect, useState } from "react";
import { AccountOffer, accountless } from "./account";
import { failureOf, failures } from "./failures";
import { useShown } from "./shown";
import look from "./Ways.module.css";

const all = words({
	it: {
		loading: "Carico l'account…",
		retry: "Riprova",
		name: "Nome",
		email: "Email",
		passkeys: "Passkey",
		count: plural({ one: "{n} passkey", other: "{n} passkey" }),
		codes: "Codici di recupero",
		left: plural({ one: "{n} da usare", other: "{n} da usare" }),
		none: "non ancora creati",
		joined: "collegato",
		apart: "non collegato",
		change: "Per cambiare come si entra, o creare nuovi codici, si apre la pagina del server nel browser.",
		open: "Gestisci nel browser",
		manage: "Gestisci",
	},
	en: {
		loading: "Loading your account…",
		retry: "Retry",
		name: "Name",
		email: "Email",
		passkeys: "Passkeys",
		count: plural({ one: "{n} passkey", other: "{n} passkeys" }),
		codes: "Recovery codes",
		left: plural({ one: "{n} left", other: "{n} left" }),
		none: "not made yet",
		joined: "connected",
		apart: "not connected",
		change: "To change how you sign in, or to make new codes, the server's page opens in the browser.",
		open: "Manage in the browser",
		manage: "Manage",
	},
});

/**
 * How the person signs in, which is changed on the server's page. Without an account there is nothing there to
 * change.
 */
export function Ways() {
	const say = useWords(all);
	const said = useWords(failures);
	const shown = useShown();
	const [account, setAccount] = useState<Account>();
	const [failed, setFailed] = useState<Failure>();
	const [opening, setOpening] = useState(false);
	const reading = useWaiting(!account && !failed);

	const load = useCallback(() => {
		readAccount().then(
			(read) => {
				setAccount(read);
				setFailed(undefined);
			},
			(error) => setFailed(failureOf(error)),
		);
	}, []);
	// Again on coming back from the browser, where it may have changed.
	useEffect(() => {
		load();
		addEventListener("focus", load);
		return () => removeEventListener("focus", load);
	}, [load]);

	const open = () => {
		setOpening(true);
		setFailed(undefined);
		openWays(shown())
			.catch((error) => setFailed(failureOf(error)))
			.finally(() => setOpening(false));
	};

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
							<dt>{say.passkeys}</dt>
							<dd>{say.count(account.passkeys)}</dd>
							<dt>{say.codes}</dt>
							<dd>{account.codes_left === null ? say.none : say.left(account.codes_left)}</dd>
							{account.outside && (
								<>
									<dt>{account.outside.provider}</dt>
									<dd>{account.outside.joined ? say.joined : say.apart}</dd>
								</>
							)}
						</>
					)}
				</dl>
			)}
			{account && accountless(account) ? (
				<AccountOffer me={account} moment="settings" />
			) : (
				<>
					<p className={look.loading}>{say.change}</p>
					<Button kind="main" aria-label={say.open} tip={say.open} busy={opening} onClick={open}>
						<Icon name="external" />
						{say.manage}
					</Button>
				</>
			)}
		</div>
	);
}
