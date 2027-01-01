import type { Failure } from "@vera/client";
import { words } from "@vera/ui";

/** Why something asked of the server was not done, and what to do. */
export const failures = words({
	it: {
		offline: "Il server non risponde. Controlla la connessione e riprova.",
		expired: "Non è più valido. Ricomincia da capo.",
		later: "Troppi tentativi. Aspetta qualche minuto e riprova.",
		signed_out: "L'accesso di questo dispositivo è terminato. Accedi di nuovo.",
		unknown: "Non c'è più.",
		no_server:
			"Questa versione di Vera non sa a quale server collegarsi. Scarica l'app dal tuo server o chiedi a chi lo gestisce.",
		keychain: "Il portachiavi del sistema non risponde. Sbloccalo e riprova.",
		browser: "Il sistema non ha aperto il browser. Imposta un browser predefinito e riprova.",
		no_accounts: "Questo server non riesce a collegare account. Avvisa chi lo gestisce.",
		switched_off: "L'amministratore del server l'ha spento.",
		busy: "Hai già due collegamenti in corso. Chiudine uno, poi riprova.",
		failed: "Non è riuscito. Riprova; se succede ancora, avvisa chi gestisce il server.",
	},
	en: {
		offline: "The server does not answer. Check your connection and try again.",
		expired: "This is no longer valid. Start again.",
		later: "Too many tries. Wait a few minutes and try again.",
		signed_out: "This device is no longer signed in. Sign in again.",
		unknown: "It is not there any more.",
		no_server:
			"This version of Vera does not know which server to use. Get the app from your server, or ask whoever runs it.",
		keychain: "The system's keychain does not answer. Unlock it and try again.",
		browser: "The system did not open the browser. Set a default browser and try again.",
		no_accounts: "This server cannot connect accounts. Tell whoever runs it.",
		switched_off: "The server's administrator has switched it off.",
		busy: "You already have two connections in progress. Close one, then try again.",
		failed: "It did not work. Try again; if it happens again, tell whoever runs the server.",
	},
});

const KNOWN: readonly string[] = Object.keys(failures.it);

/** What the core answered, as one of its reasons. */
export const failureOf = (error: unknown): Failure =>
	typeof error === "string" && KNOWN.includes(error) ? (error as Failure) : "failed";
