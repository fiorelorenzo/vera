import type { Message } from "@vera/client";
import { Messages, Refused, Thread } from "@vera/conversation";
import {
	Avatar,
	announce,
	Button,
	CHARACTERS,
	Check,
	ChoiceCards,
	COLOURS,
	CodeField,
	Confirm,
	Dialog,
	EmptyState,
	Face,
	type FaceState,
	Field,
	FileTile,
	Fold,
	Folded,
	Greeting,
	HeldButton,
	IconButton,
	List,
	type Look,
	LookChooser,
	Menu,
	MessageField,
	Notice,
	Panel,
	Progress,
	plural,
	Row,
	Segmented,
	Slider,
	Switch,
	stateWords,
	Tabs,
	useFormats,
	useWords,
	words,
} from "@vera/ui";
import { type ReactNode, useId, useState } from "react";
import look from "./Gallery.module.css";
import picture from "./picture.svg";
import { WaitStates } from "./WaitGallery";
import { WorkStates } from "./WorkGallery";

const all = words({
	en: {
		send: "Send by mail",
		later: "Change",
		no: "Do not send",
		pressed: "Send by message",
		confirm: "Confirm the answers",
		pay: "Hold to pay",
		paid: (amount: string) => `${amount} paid to Northern Power`,
		attach: "Attach",
		close: "Close",
		larger: "Make larger",
		tipHow: "A button that is only a drawing says its name: rest the pointer on it, reach it with Tab, or hold it.",
		back: "Back",
		name: "Name",
		namePlaceholder: "What the agent looks after",
		password: "Password",
		code: "The six numbers",
		wrongCode: "These numbers are wrong. Look at the latest mail.",
		show: "Show",
		mail: "Mail address",
		badMail: "This is not a mail address. It needs an @.",
		message: "Message to Ada",
		ask: "What can I do for you?",
		draft: "Send the reminders and tell me when they answer",
		long: "Yes, we can deliver before Easter: on 19 March everything is yours.\nThe drafts reach you by the 2nd, so you have a week for corrections.\nIf you like, we can look at them together before printing.",
		fromComputer: "From the computer",
		fromDrive: "From Drive",
		photo: "A photo",
		tone: "Theme",
		light: "Light",
		dark: "Dark",
		auto: "As the system",
		when: "When do we publish?",
		march2: "On 2 March",
		march2More: "advised, a Monday",
		march19: "On 19 March",
		march19More: "with the delivery",
		initiative: "Initiative",
		initiativeMore: "The agent proposes what to do next",
		memory: "Memory",
		cloud: "May go to the cloud",
		remind: "Bianchi, invoice 109",
		remindMore: "480 €, a month late",
		already: "Alveare, invoice 115",
		alreadyMore: "Payment received yesterday",
		length: "Length of the answer",
		short: "Short",
		longer: "Long",
		words: (n: number) => `about ${n} words`,
		work: "Sides of the work",
		changes: "Changes",
		tests: "Tests",
		review: "Review",
		plan: "Plan",
		changesBody: "Two files changed, one for the calendar and one for the form.",
		testsBody: "One test of fourteen does not pass.",
		reviewBody: "One note asks for a decision.",
		planBody: "Four steps, three done.",
		model: "Model for this conversation",
		quick: "Quick",
		quickMore: "Short answers, low cost",
		best: "Best",
		bestMore: "The highest quality",
		more: "More actions",
		rename: "Rename",
		remove: "Delete",
		open: "Open the dialog",
		dialogTitle: "Delete this conversation?",
		dialogBody: "The messages are deleted for everyone who reads it. This cannot be undone.",
		keep: "Keep it",
		drop: "Delete the conversation",
		disconnect: "Disconnect",
		disconnectAsk: "Disconnect this account?",
		disconnectMore: "Work that uses it stops.",
		foldTitle: "Claude",
		foldDetail: "Max subscription",
		works: "Work",
		booking: "Booking of the visits",
		waiting: "Waiting for you",
		photos: "Photos of the site",
		ofPhotos: "18 of 46",
		copy: "Copy of the site",
		off: "Stopped: the laptop is off",
		report: "November report",
		ready: "Ready",
		reminders: "Reminders",
		late: plural({ one: "{n} invoice is late", other: "{n} invoices are late" }),
		places: "Where it works",
		computer: "Computer",
		lockedPlace: "Not allowed for this work",
		stopWork: "Stop the work",
		bookingActions: "Actions on the booking",
		save: "Save",
		announce: "Announce",
		notSaved: "The change was not saved",
		noCard: "Add a card first",
		deleted: "The conversation is deleted",
		sending: "Sending",
		reminderBody: "Hello, I remind you of invoice 109 of 480 €. If you already paid it, ignore this message. Luca",
		sendFour: "Send 4 reminders",
		bill: "Electricity bill",
		to: "to Northern Power, due tomorrow",
		dontPay: "Do not pay",
		sent: "4 reminders sent",
		noConnection: "No connection",
		goesOn: "Work in the cloud goes on",
		retry: "Try again",
		change: "The price changed since you confirmed",
		see: "See",
		broke: "The site of the council does not answer. The request was not sent.",
		openPage: "Open the page",
		downloaded: "Photos downloaded",
		nothing: "No request is waiting",
		nothingMore: "I tell you when an answer of yours is needed.",
		failed: "The request was not sent",
		failedMore:
			"The site of the council did not answer at 9:12 and at 9:20. It is filled in and saved, and it is due on Friday.",
		hourly: "Try every hour",
		person: "Luca Ferri",
		you: "Ciao Marta, can we deliver before Easter?",
		rich: "Here is the **summary**, with [the sheet](https://example.com/sheet).\n\n- [x] Draft written\n- [ ] Print proof\n\n```sh\npnpm --filter catalogue build\n```\n\n| Item | Total |\n|---|---:|\n| Catalogues | €600.00 |",
		refusedText: "Move the visit to Friday",
		nearly: "Close to the longest a message can be.",
		quote: "Quote Studio Nord.pdf",
		photoName: "Site visit.jpg",
		video: "Site visit.mov",
		sentSoFar: "Sending 40%",
		unsaved: "It could not be saved",
		tooMuch: "Too long: remove about 40 characters to send it.",
		backOnline: "Connected.",
		yesterday: "30 December",
		answer: "Yes: on 19 March everything is ready. I wrote the reply, read it before it leaves.",
		thanks: "Send it",
		writingText: "I am checking the calendar",
		offlineText: "And book the room for Friday",
		stoppedText: "Here are the first three drafts",
		failedText: "I could not reach the calendar",
		next: "Next state",
		hello: "Hello, I am Ada. I can write documents.",
		tryOne: "Write an email",
		tryTwo: "Make this week's list",
	},
	it: {
		send: "Invia via mail",
		later: "Modifica",
		no: "Non inviare",
		pressed: "Invia con un messaggio",
		confirm: "Conferma le risposte",
		pay: "Tieni premuto per pagare",
		paid: (amount: string) => `${amount} pagati a Luce e Gas Nord`,
		attach: "Allega",
		close: "Chiudi",
		larger: "Ingrandisci",
		tipHow:
			"Un pulsante che è solo un disegno dice il suo nome: fermaci sopra il puntatore, raggiungilo con Tab o tienilo premuto.",
		back: "Indietro",
		name: "Nome",
		namePlaceholder: "Di cosa si occupa l'agente",
		password: "Password",
		code: "I sei numeri",
		wrongCode: "I numeri non sono giusti. Controlla l'ultima mail.",
		show: "Mostra",
		mail: "Indirizzo mail",
		badMail: "Questo non è un indirizzo mail. Serve una @.",
		message: "Messaggio per Ada",
		ask: "Cosa posso fare per te?",
		draft: "Invia i promemoria e avvisami quando rispondono",
		long: "Sì, riusciamo a consegnare prima di Pasqua: il 19 marzo è tutto da te.\nLe bozze ti arrivano entro il 2, così hai una settimana per le correzioni.\nSe vuoi le guardiamo insieme prima della stampa.",
		fromComputer: "Dal computer",
		fromDrive: "Da Drive",
		photo: "Una foto",
		tone: "Tema",
		light: "Chiaro",
		dark: "Scuro",
		auto: "Come il sistema",
		when: "Quando pubblichiamo?",
		march2: "Il 2 marzo",
		march2More: "consigliata, un lunedì",
		march19: "Il 19 marzo",
		march19More: "con la consegna",
		initiative: "Iniziativa",
		initiativeMore: "L'agente propone cosa fare dopo",
		memory: "Memoria",
		cloud: "Può passare al cloud",
		remind: "Bianchi, fattura 109",
		remindMore: "480 €, in ritardo di un mese",
		already: "Alveare, fattura 115",
		alreadyMore: "Pagamento ricevuto ieri",
		length: "Lunghezza della risposta",
		short: "Breve",
		longer: "Lunga",
		words: (n: number) => `circa ${n} parole`,
		work: "Parti del lavoro",
		changes: "Modifiche",
		tests: "Prove",
		review: "Revisione",
		plan: "Piano",
		changesBody: "Due file modificati, uno per il calendario e uno per il modulo.",
		testsBody: "Una prova su quattordici non è superata.",
		reviewBody: "Una nota richiede una decisione.",
		planBody: "Quattro passi, tre completati.",
		model: "Modello per questa conversazione",
		quick: "Veloce",
		quickMore: "Risposte rapide, costo basso",
		best: "Migliore",
		bestMore: "La qualità più alta",
		more: "Altre azioni",
		rename: "Rinomina",
		remove: "Elimina",
		open: "Apri la finestra",
		dialogTitle: "Eliminare questa conversazione?",
		dialogBody: "I messaggi vengono eliminati per tutti quelli che la leggono. Non si può annullare.",
		keep: "Conservala",
		drop: "Elimina la conversazione",
		disconnect: "Scollega",
		disconnectAsk: "Scollegare questo account?",
		disconnectMore: "I lavori che lo usano si fermano.",
		foldTitle: "Claude",
		foldDetail: "Abbonamento Max",
		works: "Lavori",
		booking: "Prenotazione delle visite",
		waiting: "In attesa di te",
		photos: "Foto del sito",
		ofPhotos: "18 di 46",
		copy: "Copia del sito",
		off: "Interrotto: portatile spento",
		report: "Report di novembre",
		ready: "Pronto",
		reminders: "Promemoria",
		late: plural({ one: "{n} fattura in ritardo", other: "{n} fatture in ritardo" }),
		places: "Dove lavora",
		computer: "Computer",
		lockedPlace: "Non permesso per questo lavoro",
		stopWork: "Ferma il lavoro",
		bookingActions: "Azioni sulla prenotazione",
		save: "Salva",
		announce: "Annuncia",
		notSaved: "La modifica non è stata salvata",
		noCard: "Prima aggiungi una carta",
		deleted: "La conversazione è stata eliminata",
		sending: "In invio",
		reminderBody: "Ciao, ti ricordo la fattura 109 da 480 €. Se l'hai già pagata, ignora pure. Luca",
		sendFour: "Invia 4 promemoria",
		bill: "Bolletta della luce",
		to: "a Luce e Gas Nord, scade domani",
		dontPay: "Non pagare",
		sent: "4 promemoria inviati",
		noConnection: "Nessuna connessione",
		goesOn: "I lavori nel cloud continuano",
		retry: "Riprova",
		change: "Il prezzo è cambiato da quando hai confermato",
		see: "Guarda",
		broke: "Il sito del Comune non risponde. La richiesta non è stata inviata.",
		openPage: "Apri la pagina",
		downloaded: "Foto scaricate",
		nothing: "Nessuna richiesta in attesa",
		nothingMore: "Ti avviso quando serve una tua risposta.",
		failed: "La richiesta non è stata inviata",
		failedMore: "Il sito del Comune non ha risposto alle 9:12 e alle 9:20. È compilata e salvata, e scade venerdì.",
		hourly: "Riprova ogni ora",
		person: "Luca Ferri",
		you: "Ciao Marta, riusciamo a consegnare prima di Pasqua?",
		rich: "Ecco il **riepilogo**, con [la scheda](https://example.com/scheda).\n\n- [x] Bozza scritta\n- [ ] Prova di stampa\n\n```sh\npnpm --filter catalogo build\n```\n\n| Voce | Totale |\n|---|---:|\n| Cataloghi | 600,00 € |",
		refusedText: "Sposta la visita a venerdì",
		nearly: "Vicino alla lunghezza massima di un messaggio.",
		quote: "Preventivo Studio Nord.pdf",
		photoName: "Sopralluogo.jpg",
		video: "Sopralluogo.mov",
		sentSoFar: "Invio 40%",
		unsaved: "Non è stato possibile salvarlo",
		tooMuch: "Troppo lungo: togli circa 40 caratteri per inviarlo.",
		backOnline: "Connesso.",
		yesterday: "30 dicembre",
		answer: "Sì: il 19 marzo è tutto pronto. Ho scritto la risposta, leggila prima che parta.",
		thanks: "Inviala",
		writingText: "Sto controllando il calendario",
		offlineText: "E prenota la sala per venerdì",
		stoppedText: "Ecco le prime tre bozze",
		failedText: "Non sono riuscito ad aprire il calendario",
		next: "Stato successivo",
		hello: "Ciao, sono Ada. Posso scrivere documenti.",
		tryOne: "Scrivi una mail",
		tryTwo: "Fai la lista della settimana",
	},
});

const ADA: Look = { colour: "yellow", character: "pebble" };
const TEO: Look = { colour: "blue", character: "crystal" };
const IRIS: Look = { colour: "coral", character: "axolotl" };
const STATES: FaceState[] = ["ready", "working", "waiting", "done", "stopped", "asleep", "listening"];
/** Three very different looks: eyes, an abstract mark, a picture. */

function Section({ name, children }: { name: string; children: ReactNode }) {
	const id = useId();
	return (
		<section className={look.section} aria-labelledby={id}>
			<h2 id={id} lang="en">
				{name}
			</h2>
			{children}
		</section>
	);
}

/** Every component in every state, with invented words. */
export function Gallery() {
	const say = useWords(all);
	return (
		<main className={look.page}>
			<Buttons />
			<Held />
			<Fields />
			<Numbers />
			<Writing />
			<Choices />
			<Sides />
			<Menus />
			<Dialogs />
			<Inlines />
			<Rows />
			<Panels />
			<Section name="Notice">
				<Notice tone="bar" title={say.noConnection} action={{ label: say.retry, onAct: () => {} }}>
					{say.goesOn}
				</Notice>
				<Notice tone="bar" icon="check">
					{say.backOnline}
				</Notice>
				<div className={look.surface}>
					<Notice tone="warning" action={{ label: say.see, onAct: () => {} }}>
						{say.change}
					</Notice>
					<Notice tone="danger" action={{ label: say.openPage, onAct: () => {} }}>
						{say.broke}
					</Notice>
				</div>
			</Section>
			<Section name="FileTile">
				<Tiles />
			</Section>
			<Section name="Dots, Waiting, Skeleton">
				<WaitStates />
			</Section>
			<Section name="Progress">
				<div className={look.surface} data-colour="blue">
					<Progress label={say.photos} value={39} />
					<Progress label={say.downloaded} value={100} />
				</div>
			</Section>
			<Section name="EmptyState">
				<EmptyState
					art={
						<div className={look.line}>
							<Face look={ADA} state="asleep" size="large" />
							<Face look={TEO} state="asleep" size="large" />
							<Face look={IRIS} state="asleep" size="large" />
						</div>
					}
					title={say.nothing}
				>
					{say.nothingMore}
				</EmptyState>
				<div className={look.surface} data-colour="yellow">
					<EmptyState
						art={<Face look={ADA} state="stopped" size="large" />}
						title={say.failed}
						failed
						actions={
							<>
								<Button>{say.openPage}</Button>
								<Button kind="main">{say.hourly}</Button>
							</>
						}
					>
						{say.failedMore}
					</EmptyState>
				</div>
			</Section>
			<Section name="Avatar">
				<div className={look.line}>
					<Avatar name={say.person} />
					<Avatar name="Sara Riva" picture={picture} />
					<Avatar name="Paolo Greco" size="small" />
				</div>
			</Section>
			<Faces />
			<Conversation />
			<Agents />
		</main>
	);
}

function Buttons() {
	const say = useWords(all);
	return (
		<Section name="Button, IconButton">
			{["coral", undefined].map((colour) => (
				<div key={colour ?? "none"} className={look.surface} data-colour={colour}>
					<div className={look.line}>
						<Button kind="main">{say.send}</Button>
						<Button>{say.later}</Button>
						<Button kind="quiet">{say.no}</Button>
						<Button aria-pressed="true">{say.pressed}</Button>
					</div>
					<div className={look.line}>
						<Button kind="main" disabled>
							{say.confirm}
						</Button>
						<Button disabled>{say.later}</Button>
						<Button kind="quiet" disabled>
							{say.no}
						</Button>
					</div>
				</div>
			))}
			<div className={look.surface} data-colour="coral">
				<div className={look.line}>
					<Button kind="main" busy>
						{say.sending}
					</Button>
					<Button busy>{say.later}</Button>
					<Button kind="quiet" busy>
						{say.no}
					</Button>
					<IconButton icon="expand" label={say.larger} busy />
				</div>
			</div>
			<div className={look.line}>
				<IconButton icon="plus" label={say.attach} />
				<IconButton icon="close" label={say.close} />
				<IconButton icon="expand" label={say.larger} />
				<IconButton icon="back" label={say.back} disabled />
			</div>
			{/* At the two edges, where the popover of a name has to stay inside the window. */}
			<div className={look.line} data-tips>
				<IconButton icon="edit" label={say.attach} />
				<IconButton icon="unlink" label={say.close} />
				<IconButton icon="renew" label={say.larger} />
				<IconButton icon="key" label={say.back} />
				<IconButton icon="copy" label={say.attach} />
			</div>
			<p>{say.tipHow}</p>
		</Section>
	);
}

function Held() {
	const say = useWords(all);
	const format = useFormats();
	const [paid, setPaid] = useState(0);
	const noCard = useId();
	return (
		<Section name="HeldButton">
			<div className={look.surface} data-colour="yellow">
				<div className={look.line}>
					<HeldButton onConfirm={() => setPaid(paid + 1)} summary={`${format.money(84.2)} ${say.to}`}>
						{say.pay}
					</HeldButton>
					<HeldButton onConfirm={() => {}} summary={format.money(84.2)} aria-describedby={noCard} disabled>
						{say.pay}
					</HeldButton>
					<HeldButton onConfirm={() => {}} summary={format.money(84.2)} busy>
						{say.pay}
					</HeldButton>
				</div>
				<p id={noCard}>{say.noCard}</p>
				{paid > 0 && <Folded>{say.paid(format.money(84.2 * paid))}</Folded>}
			</div>
		</Section>
	);
}

function Numbers() {
	const say = useWords(all);
	const [typed, setTyped] = useState("48");
	return (
		<Section name="CodeField">
			<CodeField label={say.code} value={typed} onChange={setTyped} />
			<CodeField label={say.code} value="482051" onChange={() => {}} busy />
			<CodeField label={say.code} value="111111" onChange={() => {}} error={say.wrongCode} />
		</Section>
	);
}

function Fields() {
	const say = useWords(all);
	const [name, setName] = useState("");
	const [mail, setMail] = useState("luca.example.com");
	const [password, setPassword] = useState("");
	const [about, setAbout] = useState("");
	return (
		<Section name="Field">
			<div className={look.surface} data-colour="green">
				<Field label={say.name} value={name} onChange={setName} />
				<Field label={say.mail} type="email" value={mail} onChange={setMail} error={say.badMail} />
				<Field
					label={say.password}
					type="password"
					value={password}
					onChange={setPassword}
					end={<Button kind="quiet">{say.show}</Button>}
				/>
				<Field label={say.namePlaceholder} value={about} onChange={setAbout} lines={3} />
				<Field label={say.name} value="Ada" onChange={() => {}} disabled />
			</div>
		</Section>
	);
}

function Writing() {
	const say = useWords(all);
	const [empty, setEmpty] = useState("");
	const [draft, setDraft] = useState<string>();
	const [long, setLong] = useState<string>();
	const [listening, setListening] = useState(false);
	const attach = (
		<Menu
			label={say.attach}
			up
			trigger={(button) => <IconButton {...button} icon="plus" label={say.attach} />}
			items={[
				{ id: "computer", label: say.fromComputer, onSelect: () => {} },
				{ id: "drive", label: say.fromDrive, onSelect: () => {} },
				{ id: "photo", label: say.photo, onSelect: () => {} },
			]}
		/>
	);
	return (
		<Section name="MessageField">
			<div className={look.ground} data-colour="yellow">
				<MessageField
					label={say.message}
					placeholder={say.ask}
					value={empty}
					onChange={setEmpty}
					onSend={() => setEmpty("")}
					talk={{ listening, start: () => setListening(true), stop: () => setListening(false) }}
					before={attach}
				/>
				<MessageField
					label={say.message}
					value=""
					onChange={() => {}}
					onSend={() => {}}
					talk={{ listening: true, start: () => {}, stop: () => {} }}
				/>
				<MessageField label={say.message} value={say.draft} onChange={() => {}} onSend={() => {}} busy />
				<MessageField label={say.message} value={draft ?? say.draft} onChange={setDraft} onSend={() => setDraft("")} />
				<MessageField label={say.message} value={long ?? say.long} onChange={setLong} onSend={() => setLong("")} />
				<MessageField label={say.message} value="" onChange={() => {}} onSend={() => {}} />
				<MessageField label={say.message} value={say.draft} note={say.nearly} onChange={() => {}} onSend={() => {}} />
				<MessageField
					label={say.message}
					value={say.long}
					note={say.tooMuch}
					refused
					onChange={() => {}}
					onSend={() => {}}
				/>
			</div>
		</Section>
	);
}

/* A file in every state: in a field, on its way, in a conversation, saved, refused, and a picture drawn large. */
function Tiles() {
	const say = useWords(all);
	const none = () => {};
	return (
		<div className={look.surface}>
			<FileTile name={say.quote} bytes={412_000} pdf onOpen={none} onSave={none} />
			<FileTile name={say.quote} bytes={412_000} pdf onRemove={none} />
			<FileTile name={say.photoName} bytes={2_400_000} picture thumbnail={picture} onOpen={none} onRemove={none} />
			<FileTile name={say.video} bytes={18_000_000} wait="" onRemove={none} />
			<FileTile name={say.video} bytes={18_000_000} wait={say.sentSoFar} />
			<FileTile name={say.quote} bytes={412_000} pdf saved onShow={none} onSave={none} />
			<FileTile name={say.quote} bytes={412_000} pdf note={say.unsaved} failed onSave={none} />
			<FileTile name={say.photoName} bytes={2_400_000} picture large thumbnail={picture} onOpen={none} onSave={none} />
			<MessageField
				label={say.message}
				value=""
				onChange={none}
				onSend={none}
				files={[
					<FileTile key="a" name={say.photoName} bytes={2_400_000} picture thumbnail={picture} onRemove={none} />,
					<FileTile key="b" name={say.quote} bytes={412_000} pdf onRemove={none} />,
				]}
			/>
		</div>
	);
}

function Choices() {
	const say = useWords(all);
	const [theme, setTheme] = useState<"light" | "dark" | "auto">("light");
	const [when, setWhen] = useState<"first" | "second">("first");
	const [on, setOn] = useState({ initiative: true, memory: false, remind: true, already: false });
	const [length, setLength] = useState(40);
	const toggle = (key: keyof typeof on) => (checked: boolean) => setOn({ ...on, [key]: checked });
	return (
		<Section name="Segmented, ChoiceCards, Switch, Check, Slider">
			<div className={look.surface} data-colour="blue">
				<Segmented
					label={say.tone}
					options={[
						{ value: "light", label: say.light },
						{ value: "dark", label: say.dark },
						{ value: "auto", label: say.auto },
					]}
					value={theme}
					onChange={setTheme}
				/>
				<ChoiceCards
					label={say.when}
					options={[
						{ value: "first", label: say.march2, detail: say.march2More },
						{ value: "second", label: say.march19, detail: say.march19More },
					]}
					value={when}
					onChange={setWhen}
				/>
				<div>
					<Switch
						label={say.initiative}
						detail={say.initiativeMore}
						checked={on.initiative}
						onChange={toggle("initiative")}
					/>
					<Switch label={say.memory} checked={on.memory} onChange={toggle("memory")} />
					<Switch label={say.cloud} checked onChange={() => {}} disabled />
				</div>
				<div>
					<Check label={say.remind} detail={say.remindMore} checked={on.remind} onChange={toggle("remind")} />
					<Check label={say.already} detail={say.alreadyMore} checked={on.already} onChange={toggle("already")} />
					<Check label={say.memory} checked onChange={() => {}} disabled />
				</div>
				<Slider
					label={say.length}
					value={length}
					onChange={setLength}
					min={10}
					max={120}
					step={10}
					ends={[say.short, say.longer]}
					say={say.words}
				/>
			</div>
		</Section>
	);
}

function Sides() {
	const say = useWords(all);
	const [side, setSide] = useState<"changes" | "tests" | "review" | "plan">("changes");
	const body = { changes: say.changesBody, tests: say.testsBody, review: say.reviewBody, plan: say.planBody };
	return (
		<Section name="Tabs">
			<div className={look.surface}>
				<Tabs
					label={say.work}
					tabs={[
						{ value: "changes", label: say.changes },
						{ value: "tests", label: say.tests, count: 1, alert: true },
						{ value: "review", label: say.review, count: 1 },
						{ value: "plan", label: say.plan },
					]}
					value={side}
					onChange={setSide}
				>
					<p>{body[side]}</p>
				</Tabs>
			</div>
		</Section>
	);
}

function Menus() {
	const say = useWords(all);
	const [model, setModel] = useState("quick");
	const [place, setPlace] = useState(1);
	return (
		<Section name="Menu">
			<div className={look.line}>
				<Menu
					label={say.model}
					trigger={(button) => <Button {...button}>{model === "quick" ? say.quick : say.best}</Button>}
					items={[
						{
							id: "quick",
							label: say.quick,
							detail: say.quickMore,
							checked: model === "quick",
							onSelect: () => setModel("quick"),
						},
						{
							id: "best",
							label: say.best,
							detail: say.bestMore,
							checked: model === "best",
							onSelect: () => setModel("best"),
						},
					]}
				/>
				<Menu
					label={say.more}
					end
					trigger={(button) => <IconButton {...button} icon="chevron" label={say.more} />}
					items={[
						{ id: "rename", label: say.rename, onSelect: () => {} },
						{ id: "remove", label: say.remove, onSelect: () => {} },
					]}
				/>
				<Menu
					label={say.places}
					trigger={(button) => <Button {...button}>{say.places}</Button>}
					items={Array.from({ length: 20 }, (_, at) => ({
						id: `${at}`,
						label: `${say.computer} ${at + 1}`,
						checked: at + 1 === place,
						...(at > 16 && { disabled: true, detail: say.lockedPlace }),
						onSelect: () => setPlace(at + 1),
					}))}
				/>
			</div>
		</Section>
	);
}

function Dialogs() {
	const say = useWords(all);
	const [open, setOpen] = useState(false);
	return (
		<Section name="Dialog">
			<div className={look.line}>
				<Button onClick={() => setOpen(true)}>{say.open}</Button>
				<Button onClick={() => announce(say.notSaved)}>{say.announce}</Button>
			</div>
			<Dialog open={open} onClose={() => setOpen(false)} title={say.dialogTitle}>
				<p>{say.dialogBody}</p>
				<div className={look.line}>
					<Button kind="quiet" onClick={() => setOpen(false)}>
						{say.keep}
					</Button>
					<Button onClick={() => announce(say.notSaved)}>{say.save}</Button>
					<Button
						kind="main"
						onClick={() => {
							announce(say.deleted);
							setOpen(false);
						}}
					>
						{say.drop}
					</Button>
				</div>
			</Dialog>
		</Section>
	);
}

function Inlines() {
	const say = useWords(all);
	const [open, setOpen] = useState(false);
	const [asking, setAsking] = useState(false);
	return (
		<Section name="Fold, Confirm">
			<Fold title={say.foldTitle} detail={say.foldDetail} open={open} onToggle={() => setOpen(!open)}>
				<div className={look.line}>
					<Button onClick={() => setAsking(true)}>{say.disconnect}</Button>
				</div>
				{asking && (
					<Confirm
						question={say.disconnectAsk}
						yes={say.disconnect}
						no={say.keep}
						onYes={() => setAsking(false)}
						onNo={() => setAsking(false)}
					>
						<p>{say.disconnectMore}</p>
					</Confirm>
				)}
			</Fold>
		</Section>
	);
}

function Rows() {
	const say = useWords(all);
	const [current, setCurrent] = useState("booking");
	return (
		<Section name="List, Row">
			<List label={say.works}>
				<Row
					leading={<Face look={TEO} state="waiting" size="small" />}
					title={say.booking}
					detail={say.waiting}
					tone="waiting"
					current={current === "booking"}
					onOpen={() => setCurrent("booking")}
					trailing={
						<Menu
							label={say.bookingActions}
							end
							trigger={(button) => <IconButton {...button} icon="chevron" label={say.bookingActions} />}
							items={[
								{ id: "rename", label: say.rename, onSelect: () => {} },
								{ id: "stop", label: say.stopWork, onSelect: () => {} },
								{ id: "remove", label: say.remove, onSelect: () => {} },
							]}
						/>
					}
				/>
				<Row
					leading={<Face look={TEO} state="working" size="small" />}
					title={say.photos}
					detail={say.ofPhotos}
					current={current === "photos"}
					onOpen={() => setCurrent("photos")}
					trailing={<IconButton icon="close" label={say.stopWork} />}
				>
					<span data-colour="blue">
						<Progress label={say.photos} value={39} />
					</span>
				</Row>
				<Row
					leading={<Face look={IRIS} state="stopped" size="small" />}
					title={say.copy}
					detail={say.off}
					tone="stopped"
					onOpen={() => setCurrent("copy")}
				/>
				<Row
					leading={<Face look={ADA} state="done" size="small" />}
					title={say.report}
					detail={say.ready}
					meta={say.yesterday}
					trailing={<Avatar name={say.person} size="small" />}
				/>
			</List>
		</Section>
	);
}

function Panels() {
	const say = useWords(all);
	const format = useFormats();
	const [sent, setSent] = useState(false);
	const due = new Date(2027, 0, 12).getTime();
	return (
		<Section name="Panel, Folded">
			<div className={look.ground} data-colour="yellow">
				{sent ? (
					<Folded onUndo={() => setSent(false)} takeFocus>
						{say.sent}
					</Folded>
				) : (
					<Panel
						title={say.reminders}
						about={say.late(5)}
						actions={<IconButton icon="expand" label={say.larger} />}
						foot={
							<>
								<Button kind="quiet">{say.no}</Button>
								<Button kind="main" onClick={() => setSent(true)}>
									{say.sendFour}
								</Button>
							</>
						}
					>
						<p>{say.reminderBody}</p>
					</Panel>
				)}
				<Panel
					title={say.bill}
					about={format.weekday(due)}
					foot={
						<>
							<Button kind="quiet">{say.dontPay}</Button>
							<HeldButton onConfirm={() => {}} summary={`${format.money(1284.2)} ${say.to}`}>
								{say.pay}
							</HeldButton>
						</>
					}
				>
					<p>
						{format.money(1284.2)} {say.to}
					</p>
				</Panel>
				<Folded busy onUndo={() => {}}>
					{say.sent}
				</Folded>
				<Folded>{say.paid(format.money(84.2))}</Folded>
			</div>
			{/* In a place that gives no width of its own, they keep one. */}
			<div className={look.shrunk} data-shrunk="">
				<Panel title={say.report}>
					<p>{say.late(1)}</p>
				</Panel>
			</div>
			<div className={look.shrunk} data-shrunk="">
				<Messages
					agent="Ada"
					messages={[
						{
							id: "9",
							author: { kind: "agent", id: "a" },
							at: 0,
							text: say.answer,
							state: { over: "done" },
							files: [],
							sending: null,
						},
					]}
				/>
			</div>
		</Section>
	);
}

function Faces() {
	const say = useWords(all);
	const states = useWords(stateWords);
	const [at, setAt] = useState(0);
	const state = STATES[at % STATES.length] as FaceState;
	const [chosen, setChosen] = useState<Look>(ADA);
	return (
		<Section name="Face">
			<div className={look.surface}>
				<div className={look.faces}>
					{STATES.map((each) => (
						<figure key={each}>
							<Face look={ADA} state={each} size="large" name="Ada" />
							<figcaption>{states[each]}</figcaption>
						</figure>
					))}
				</div>
				<div className={look.line}>
					<Face look={ADA} state={state} size="hero" name="Ada" />
					<Button onClick={() => setAt(at + 1)}>{say.next}</Button>
				</div>
				{(["large", "medium", "small"] as const).map((size) => (
					<div key={size} className={look.line}>
						{CHARACTERS.map((character, i) => (
							<Face key={character} look={{ colour: COLOURS[i % COLOURS.length] ?? "yellow", character }} size={size} />
						))}
					</div>
				))}
				<div className={look.line}>
					<Face look={{ colour: "coral", mark: "A" }} />
					<Face look={{ colour: "sand", mark: "S" }} state="waiting" />
					<Face look={{ colour: "coral", picture }} />
					<Face look={{ colour: "green", mark: "L" }} state="done" />
					<Face look={{ colour: "green", picture }} state="stopped" />
				</div>
				<LookChooser look={chosen} onChange={setChosen} name="Ada" />
				<Greeting
					look={ADA}
					text={say.hello}
					tries={[
						{ label: say.tryOne, onTry: () => {} },
						{ label: say.tryTwo, onTry: () => {} },
					]}
				/>
			</div>
		</Section>
	);
}

function Agents() {
	return (
		<Section name="Steps, Helpers, Requests, Notices">
			<WorkStates />
		</Section>
	);
}

function Conversation() {
	const say = useWords(all);
	const message = (
		id: string,
		kind: "person" | "agent",
		text: string,
		state: Message["state"] = { over: "done" },
	): Message => ({
		id,
		author: { kind, id: kind },
		at: 0,
		text,
		state,
		files: [],
		sending: null,
	});
	return (
		<Section name="Messages, Thread">
			<Messages
				agent="Ada"
				face={ADA}
				messages={[
					message("1", "person", say.you),
					message("2", "agent", say.answer),
					message("3", "person", say.thanks),
					message("4", "agent", say.stoppedText, { over: "stopped" }),
					message("5", "agent", say.failedText, { over: "failed" }),
					message("6", "agent", say.writingText, "writing"),
					// Written with no connection: it leaves when there is one.
					message("10", "person", say.offlineText, "waiting"),
				]}
				onCancel={() => {}}
			/>
			<Messages agent="Teo" messages={[message("11", "agent", say.rich)]} />
			<Refused of="message" text={say.refusedText} why="too_long" onRewrite={() => {}} onRemove={() => {}} />
			<Refused of="conversation" text={say.refusedText} why="not_allowed" onRewrite={() => {}} onRemove={() => {}} />
			<div className={look.thread}>
				<Thread
					agent="Ada"
					face={ADA}
					onOpenLink={() => {}}
					messages={Array.from({ length: 12 }, (_, n) =>
						message(`t${n}`, n % 2 ? "agent" : "person", n % 2 ? say.answer : say.you),
					)}
				/>
			</div>
			<Messages agent="Teo" messages={[message("7", "person", say.draft), message("8", "agent", say.answer)]} />
		</Section>
	);
}
