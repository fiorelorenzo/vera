import { type Account, type Failure, openWays, account as readAccount } from "@vera/client";
import { Button, Icon, Notice, plural, useWords, words } from "@vera/ui";
import { useCallback, useEffect, useState } from "react";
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
		joined: "collegato",
		apart: "non collegato",
		change: "Per aggiungere o togliere un modo di entrare si apre la pagina del server nel browser.",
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
		joined: "connected",
		apart: "not connected",
		change: "To add or remove a way of signing in, the server's page opens in the browser.",
		open: "Manage in the browser",
		manage: "Manage",
	},
});

/** How the person signs in, which is changed on the server's page. */
export function Ways() {
	const say = useWords(all);
	const said = useWords(failures);
	const shown = useShown();
	const [account, setAccount] = useState<Account>();
	const [failed, setFailed] = useState<Failure>();
	const [opening, setOpening] = useState(false);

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
			{!account && !failed && <p className={look.loading}>{say.loading}</p>}
			{account && (
				<dl>
					<dt>{say.name}</dt>
					<dd>{account.name}</dd>
					<dt>{say.email}</dt>
					<dd>{account.email}</dd>
					<dt>{say.passkeys}</dt>
					<dd>{say.count(account.passkeys)}</dd>
					{account.outside && (
						<>
							<dt>{account.outside.provider}</dt>
							<dd>{account.outside.joined ? say.joined : say.apart}</dd>
						</>
					)}
				</dl>
			)}
			<p className={look.loading}>{say.change}</p>
			<Button kind="main" aria-label={say.open} tip={say.open} busy={opening} onClick={open}>
				<Icon name="external" />
				{say.manage}
			</Button>
		</div>
	);
}
