import type { Agent, Ask, Message, Work } from "@vera/client";
import { type Live, LiveContext, type Mark, Messages, NowLine, Segment } from "@vera/conversation";
import {
	Button,
	Dots,
	Folded,
	IconButton,
	List,
	MessageField,
	Notice,
	Row,
	Skeleton,
	useWords,
	Waiting,
	words,
} from "@vera/ui";
import look from "./Gallery.module.css";

const all = words({
	it: {
		send: "Invia",
		share: "Condividi",
		retry: "Riprova",
		later: "Annulla",
		copied: "Promemoria inviati",
		starting: "Preparo il computer",
		contacting: "Contatto il fornitore",
		cancel: "Annulla",
		offline: "Nessuna connessione",
		offlineMore: "Puoi scrivere: i messaggi partono quando torna.",
		removing: "Rimuovo Portatile…",
		job: "Catalogo di primavera",
		working: "Al lavoro",
		loading: "Carico…",
		intent: "Controllo che le prove passino",
		ask: "Controlla il catalogo",
		writing: "Sto controllando il calendario",
		draft: "Invia i promemoria",
		message: "Messaggio",
		stop: "Ferma il lavoro",
		helper: "Cerca le foto del cantiere",
	},
	en: {
		send: "Send",
		share: "Share",
		retry: "Retry",
		later: "Cancel",
		copied: "Reminders sent",
		starting: "Getting the computer ready",
		contacting: "Contacting the provider",
		cancel: "Cancel",
		offline: "No connection",
		offlineMore: "You can write: your messages leave when it is back.",
		removing: "Removing Portatile…",
		job: "Spring catalogue",
		working: "Working",
		loading: "Loading…",
		intent: "Checking that the tests pass",
		ask: "Check the catalogue",
		writing: "I am checking the calendar",
		draft: "Send the reminders",
		message: "Message",
		stop: "Stop the work",
		helper: "Looking for the photos of the site",
	},
});

const ELIA: Agent = { id: "a1", name: "Elia", look: { colour: "coral", character: "shell" }, space: null };

const live: Live = {
	actions: {
		decide: async () => {},
		answer: async () => {},
		answerOffer: async () => {},
		workIn: async () => {},
		leave: async () => {},
		openStep: async () => null,
		stopRunning: async () => {},
		goOnPaid: async () => {},
		stopWaiting: async () => {},
	},
	agent: ELIA.name,
	look: ELIA.look,
	offline: false,
	computer: "Portatile",
	folders: undefined,
	chooser: undefined,
	sending: new Set(["w1"]),
	refused: new Map(),
	yours: true,
	openModels: () => {},
	openChanges: () => {},
	openLink: () => {},
	helpers: [{ helper: "h1", steps: 4, doing: "read" }],
	tasks: new Map(),
	behind: [],
	stopping: new Set(),
	stopped: undefined,
	resumesAt: null,
};

const work = (n: number, did: object): Work => ({ n, at: 0, after: null, ...did }) as Work;

const permission: Ask = {
	kind: "permission",
	step: "s9",
	call: "bash: pnpm publish --tag prova",
	input: '{"command":"pnpm publish --tag prova"}',
	reaches: [],
	lasts: null,
	cut: null,
	why: null,
	same: null,
};

/** Every wait of the interface, together: one family, and none of them still. */
export function WaitStates() {
	const say = useWords(all);
	const message = (id: string, kind: "person" | "agent", text: string, state: Message["state"]): Message => ({
		id,
		author: { kind, id: kind },
		at: 0,
		text,
		state,
		files: [],
		sending: null,
	});
	return (
		<LiveContext value={live}>
			<div className={look.surface} data-colour="coral">
				<div className={look.line}>
					<Button kind="main" busy>
						{say.send}
					</Button>
					<Button busy>{say.share}</Button>
					<Button kind="quiet" busy>
						{say.later}
					</Button>
					<IconButton icon="renew" label={say.retry} busy />
					<Dots />
				</div>
				<Waiting long={false}>{say.contacting}</Waiting>
				<Waiting long={{ after: 0, action: { label: say.cancel, onAct: () => {} } }}>{say.starting}</Waiting>
				<Folded busy onUndo={() => {}}>
					{say.copied}
				</Folded>
				<Notice tone="warning" waiting>
					{say.removing}
				</Notice>
				<List label={say.working}>
					<Row title={say.job} detail={say.working} waiting onOpen={() => {}} />
				</List>
			</div>
			<Notice tone="bar" waiting title={say.offline} action={{ label: say.retry, icon: "renew", onAct: () => {} }}>
				{say.offlineMore}
			</Notice>
			<div className={look.ground} data-colour="coral">
				<NowLine
					agent={ELIA}
					state="working"
					now={{ computer: null, without: null, working: true, doing: null, helpers: [] }}
				/>
				<NowLine
					agent={ELIA}
					state="working"
					now={{
						computer: null,
						without: null,
						working: true,
						doing: { tool: "bash", intent: say.intent },
						helpers: [],
					}}
				/>
				<Segment
					items={[
						work(1, { did: "step", step: "s1", tool: "bash", intent: say.intent, input: "{}", result: null }),
						work(2, { did: "helper", helper: "h1", kind: "task", about: say.helper, state: "working" }),
						work(3, { did: "request", request: "w1", ask: permission, closed: null }),
					]}
				/>
				<Messages
					agent={ELIA.name}
					face={ELIA.look}
					messages={[
						message("w2", "agent", say.writing, "writing"),
						message("w3", "person", say.draft, "waiting"),
						message("w4", "person", say.ask, { over: "done" }),
					]}
					marked={{
						marks: new Map<string, Mark>([["w4", "pending"]]),
						leaving: new Set(),
						onSendNow: () => {},
						onTakeBack: () => {},
					}}
				/>
				<MessageField label={say.message} value="" onChange={() => {}} onSend={() => {}} busy />
				<MessageField
					label={say.message}
					value=""
					onChange={() => {}}
					onSend={() => {}}
					stop={{ label: say.stop, shortcut: "Control+.", onStop: () => {}, busy: true }}
				/>
				{(["messages", "rows", "card", "lines", "page"] as const).map((of) => (
					<Skeleton key={of} of={of} label={say.loading} />
				))}
			</div>
		</LiveContext>
	);
}
