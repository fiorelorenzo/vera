import { type Connection, networkBack } from "@vera/client";
import { announce, Notice, plural, useWords, words } from "@vera/ui";
import { useEffect, useRef, useState } from "react";

const all = words({
	it: {
		offline: "Nessuna connessione",
		offlineMore: "Puoi scrivere: i messaggi partono quando torna.",
		connecting: "Connessione al server in corso…",
		signedOut: "Il server non accetta questo accesso. I messaggi restano sul dispositivo.",
		outdated: "Questa versione di Vera è troppo vecchia per il server. Aggiornala: i messaggi restano sul dispositivo.",
		retry: "Riprova",
		back: "Connesso.",
		sent: plural({ one: "Inviato {n} messaggio in attesa.", other: "Inviati {n} messaggi in attesa." }),
	},
	en: {
		offline: "No connection",
		offlineMore: "You can write: your messages leave when it is back.",
		connecting: "Connecting to the server…",
		signedOut: "The server does not accept this sign-in. Your messages stay on the device.",
		outdated: "This version of Vera is too old for the server. Update it: your messages stay on the device.",
		retry: "Retry",
		back: "Connected.",
		sent: plural({ one: "{n} waiting message was sent.", other: "{n} waiting messages were sent." }),
	},
});

/** How long connecting takes before it is worth saying. */
const SLOW_MS = 3000;
/** How long "connected again" stays. */
const BACK_MS = 4000;

type Shown = "offline" | "connecting" | "signed_out" | "outdated" | "back" | undefined;

/** The state of the connection, in one sentence and only when it matters. */
export function ConnectionBar({ connection, unsent }: { connection: Connection; unsent: number }) {
	const say = useWords(all);
	const [slow, setSlow] = useState(false);
	/** Cut off: the tries in between do not change what is said. */
	const [down, setDown] = useState(false);
	const [sent, setSent] = useState(0);
	/** The most that was waiting while cut off. */
	const waited = useRef(0);
	if (connection === "offline" && !down) setDown(true);
	if (down) waited.current = Math.max(waited.current, unsent);

	useEffect(() => {
		if (connection !== "connecting") return;
		const timer = window.setTimeout(() => setSlow(true), SLOW_MS);
		return () => {
			window.clearTimeout(timer);
			setSlow(false);
		};
	}, [connection]);
	// Back once the line is there and nothing waits any more: then it is true that everything was sent.
	useEffect(() => {
		if (!down || connection !== "online" || unsent > 0) return;
		setDown(false);
		setSent(waited.current);
		waited.current = 0;
	}, [down, connection, unsent]);
	useEffect(() => {
		if (!sent) return;
		const timer = window.setTimeout(() => setSent(0), BACK_MS);
		return () => window.clearTimeout(timer);
	}, [sent]);

	const shown: Shown =
		connection === "signed_out" || connection === "outdated"
			? connection
			: down && connection !== "online"
				? "offline"
				: connection === "connecting" && slow
					? "connecting"
					: sent
						? "back"
						: undefined;
	const text = {
		offline: `${say.offline}. ${say.offlineMore}`,
		connecting: say.connecting,
		signed_out: say.signedOut,
		outdated: say.outdated,
		back: `${say.back} ${say.sent(sent)}`,
	};
	const spoken = shown && text[shown];
	useEffect(() => {
		if (spoken) announce(spoken);
	}, [spoken]);

	if (!shown) return null;
	if (shown === "offline")
		return (
			<Notice tone="bar" title={say.offline} action={{ label: say.retry, onAct: () => void networkBack() }}>
				{say.offlineMore}
			</Notice>
		);
	return (
		<Notice tone="bar" icon={shown === "back" ? "check" : shown === "connecting" ? "busy" : "warning"}>
			{text[shown]}
		</Notice>
	);
}
