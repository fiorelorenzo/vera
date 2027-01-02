import { type Connection, networkBack } from "@vera/client";
import { announce, Notice, plural, useLong, useWords, words } from "@vera/ui";
import { useEffect, useRef, useState } from "react";

const all = words({
	it: {
		offline: "Nessuna connessione",
		offlineMore: "Puoi scrivere: i messaggi partono quando torna.",
		connecting: "Connessione al server in corso…",
		slow: "Sta impiegando più del solito.",
		signedOut: "Il server non accetta questo accesso. I messaggi restano sul dispositivo.",
		outdated: "Questa versione di Vera è troppo vecchia per il server. Aggiornala: i messaggi restano sul dispositivo.",
		tooMany: "Scollegato: ci sono troppi tuoi dispositivi collegati.",
		retry: "Riprova",
		back: "Connesso.",
		sent: plural({ one: "Inviato {n} messaggio in attesa.", other: "Inviati {n} messaggi in attesa." }),
	},
	en: {
		offline: "No connection",
		offlineMore: "You can write: your messages leave when it is back.",
		connecting: "Connecting to the server…",
		slow: "It is taking longer than usual.",
		signedOut: "The server does not accept this sign-in. Your messages stay on the device.",
		outdated: "This version of Vera is too old for the server. Update it: your messages stay on the device.",
		tooMany: "Disconnected: too many of your devices are connected.",
		retry: "Retry",
		back: "Connected.",
		sent: plural({ one: "{n} waiting message was sent.", other: "{n} waiting messages were sent." }),
	},
});

/** How long connecting takes before it is worth saying. */
const SLOW_MS = 3000;
/** How long "connected again" stays. */
const BACK_MS = 4000;

type Shown = "offline" | "connecting" | "signed_out" | "outdated" | "too_many_devices" | "back" | undefined;

/** The state of the connection, in one sentence and only when it matters. */
export function ConnectionBar({
	connection,
	unsent,
	sent,
}: {
	connection: Connection;
	/** Messages waiting to leave. */
	unsent: number;
	/** Messages that have reached the server since the app started. */
	sent: number;
}) {
	const say = useWords(all);
	const [slow, setSlow] = useState(false);
	/** Cut off: the tries in between do not change what is said. */
	const [down, setDown] = useState(false);
	/** How many of the messages that waited have left, once it is back. */
	const [left, setLeft] = useState(0);
	/** What had reached the server when the line was lost. */
	const before = useRef(0);
	/** A try the person asked for, and whether it has started. */
	const [tried, setTried] = useState<"asked" | "trying">();
	if (connection === "offline" && !down) {
		setDown(true);
		before.current = sent;
	}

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
		setLeft(sent - before.current);
	}, [down, connection, unsent, sent]);
	useEffect(() => {
		if (!left) return;
		const timer = window.setTimeout(() => setLeft(0), BACK_MS);
		return () => window.clearTimeout(timer);
	}, [left]);

	// Every state of the connection has its case: a new one does not compile until it is said here.
	const shown = ((): Shown => {
		switch (connection) {
			case "signed_out":
			case "outdated":
			case "too_many_devices":
				return connection;
			case "offline":
				return "offline";
			case "connecting":
				return down ? "offline" : slow ? "connecting" : undefined;
			case "online":
				return left ? "back" : undefined;
			default:
				return connection satisfies never;
		}
	})();
	const text = {
		offline: `${say.offline}. ${say.offlineMore}`,
		connecting: say.connecting,
		signed_out: say.signedOut,
		outdated: say.outdated,
		too_many_devices: say.tooMany,
		back: `${say.back} ${say.sent(left)}`,
	};
	// Connecting for long is said, with the way to try again.
	const long = useLong(shown === "connecting");
	if (long) text.connecting = `${say.connecting} ${say.slow}`;
	const spoken = shown && text[shown];
	useEffect(() => {
		if (spoken) announce(spoken);
	}, [spoken]);

	if (!shown) return null;
	// The person's own try is seen on the button until it is over.
	if (tried === "asked" && connection === "connecting") setTried("trying");
	if (tried === "trying" && connection !== "connecting") setTried(undefined);
	const retry = {
		label: say.retry,
		icon: "renew" as const,
		busy: tried === "trying",
		onAct: () => {
			setTried("asked");
			void networkBack();
		},
	};
	if (shown === "offline")
		return (
			<Notice tone="bar" waiting title={say.offline} action={retry}>
				{say.offlineMore}
			</Notice>
		);
	if (shown === "too_many_devices")
		return (
			<Notice tone="bar" action={retry}>
				{say.tooMany}
			</Notice>
		);
	return (
		<Notice
			tone="bar"
			icon={shown === "back" ? "check" : "warning"}
			waiting={shown === "connecting"}
			{...(long ? { action: retry } : {})}
		>
			{text[shown]}
		</Notice>
	);
}
