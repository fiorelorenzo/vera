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
		not_an_address: "Non è un indirizzo mail. Controllalo e riprova.",
		mail_failed: "La mail non è partita. Controlla l'indirizzo e riprova tra poco.",
		wrong_numbers: "I numeri non sono giusti. Controlla l'ultima mail.",
		numbers_over: "Questi numeri non valgono più. Fattene mandare di nuovi.",
		not_invited: "Per questo indirizzo non c'è un invito. Chiedi a chi usa Vera di invitarti.",
		other_address: "L'invito è per un altro indirizzo. Entra con l'indirizzo a cui è arrivato.",
		unverified: "Google non ha verificato questo indirizzo. Entra con i numeri per mail.",
		held: "Password e account collegati sono ancora chiusi per questo dispositivo.",
		codes_wait: "Un codice ha tolto ogni altro modo di entrare da pochi giorni: per ora restano validi quelli che hai.",
		code_guard: "È stato usato un codice da pochi giorni: questo si fa da un dispositivo che c'era già.",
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
		not_an_address: "That is not a mail address. Check it and try again.",
		mail_failed: "The mail did not leave. Check the address and try again shortly.",
		wrong_numbers: "These numbers are wrong. Look at the latest mail.",
		numbers_over: "These numbers are no longer good. Have new ones sent.",
		not_invited: "There is no invitation for this address. Ask whoever uses Vera to invite you.",
		other_address: "The invitation is for another address. Get in with the address it was sent to.",
		unverified: "Google has not checked this address. Get in with the numbers by mail.",
		held: "Passwords and connected accounts are still closed to this device.",
		codes_wait: "A code removed every other way in a few days ago: the ones you have stay good for now.",
		code_guard: "A code was used a few days ago: this is done from a device that was there already.",
		failed: "It did not work. Try again; if it happens again, tell whoever runs the server.",
	},
});

const KNOWN: readonly string[] = Object.keys(failures.it);

/** What the core answered, as one of its reasons. */
export const failureOf = (error: unknown): Failure =>
	typeof error === "string" && KNOWN.includes(error) ? (error as Failure) : "failed";
