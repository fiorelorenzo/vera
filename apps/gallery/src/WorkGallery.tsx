import type { Agent, Ask, Closed, Computer, FileDiff, Review as Listed, Message, Notice, Work } from "@vera/client";
import {
	Behind,
	ComputerLines,
	type Live,
	LiveContext,
	type Mark,
	Messages,
	ModeMenu,
	NowLine,
	Request,
	Review,
	Segment,
	shapes,
} from "@vera/conversation";
import { MessageField, useWords, words } from "@vera/ui";
import type { ReactNode } from "react";

const all = words({
	it: {
		intent: "Controllo che le prove passino",
		fix: "Correggo il titolo del catalogo",
		helper: "Cerca le foto del cantiere",
		other: "Rilegge il preventivo",
		question: "Quando pubblichiamo il catalogo?",
		first: "Il 2 marzo",
		why: "È un lunedì e Sara Riva lo aspetta",
		second: "Il 19 marzo",
		which: "Quali lingue?",
		italian: "Italiano",
		english: "Inglese",
		word: "Fatto. Le prove passano.",
		ask: "Controlla il catalogo",
		write: "Scrivi per correggere il lavoro",
		stop: "Ferma il lavoro",
		message: "Messaggio",
	},
	en: {
		intent: "Checking that the tests pass",
		fix: "Fixing the title of the catalogue",
		helper: "Looking for the photos of the site",
		other: "Reading the quote again",
		question: "When do we publish the catalogue?",
		first: "On 2 March",
		why: "It is a Monday and Sara Riva expects it",
		second: "On 19 March",
		which: "Which languages?",
		italian: "Italian",
		english: "English",
		word: "Done. The tests pass.",
		ask: "Check the catalogue",
		write: "Write to correct the work",
		stop: "Stop the work",
		message: "Message",
	},
});

const AT = new Date(2026, 11, 30, 9, 41).getTime();
const ELIA: Agent = { id: "a1", name: "Elia", look: { colour: "coral", character: "shell" }, space: null };
const PORTATILE: Computer = {
	id: "k1",
	name: "Portatile",
	on: true,
	since: AT,
	missing: null,
	machine: null,
	waiting: false,
};

let n = 0;
const work = (did: object): Work => ({ n: ++n, at: AT, after: null, ...did }) as Work;

const step = (id: string, tool: string, intent: string | null, ok: boolean | null, more = false) =>
	work({
		did: "step",
		step: id,
		tool,
		intent,
		input: '{"command":"pnpm test --filter catalogo"}',
		more,
		result: ok === null ? null : { ok, output: ok ? "12 passed" : "1 failed: catalogo.test.ts", more },
	});

const permission = (more: Partial<Extract<Ask, { kind: "permission" }>> = {}): Ask => ({
	kind: "permission",
	step: "s9",
	call: "bash: pnpm publish",
	input: '{"command":"pnpm publish --filter catalogo","timeout":600}',
	reaches: [],
	lasts: null,
	cut: null,
	why: null,
	same: null,
	...more,
});

const request = (id: string, ask: Ask, closed: Closed | null = null) =>
	work({ did: "request", request: id, ask, closed });

const NOTICES: Notice[] = [
	{ notice: "gave_up", tries: 3 },
	{ notice: "not_resumed", why: "session not found" },
	{ notice: "not_delivered", tries: 3, why: "the model did not answer" },
	{ notice: "failed", why: "no space left on device" },
	{ notice: "skipped" },
	{ notice: "retrying", why: "529 overloaded" },
	{
		notice: "fell_back",
		from: "Claude Opus 5.6",
		to: "Claude Sonnet 5.6",
		why: { is: "limited", back_at: AT },
		paid: false,
	},
	{ notice: "fell_back", from: "Claude Sonnet 5.6", to: "DeepSeek V4 Pro", why: { is: "ended" }, paid: true },
	{ notice: "back", to: "Claude Opus 5.6" },
	{ notice: "said", error: false, text: "Context was summarised." },
	{ notice: "too_large" },
	{ notice: "committed", branch: "vera/catalogo", commit: "3f1c9a2b7d4e8f10" },
	{
		notice: "unchecked",
		places: [
			{ path: "docs/old", why: { why: "replaced" } },
			{ path: "a/b/c", why: { why: "too_deep" } },
			{ path: "photos", why: { why: "failed", error: "permission denied" } },
		],
	},
	{ notice: "tools_missing", tools: ["browser", "web_search"] },
	{ notice: "job_stopped", tool: "write", wrote: "/home/luca/.profile" },
	{ notice: "no_account" },
	{ notice: "ask_plan", space: "s1" },
	{
		notice: "account",
		provider: "anthropic",
		name: "Claude",
		account: null,
		by_use: false,
		fault: { is: "limited", back_at: AT },
		paid_off: true,
	},
	{
		notice: "account",
		provider: "anthropic",
		name: "Claude",
		account: "Studio Nord",
		by_use: false,
		fault: { is: "ended" },
		paid_off: false,
	},
	{ notice: "paid_now", to: "DeepSeek V4 Pro" },
	{ notice: "still_limited", tries: 3 },
	{ notice: "unknown" },
];

const live = (more: Partial<Live> = {}): Live => ({
	actions: {
		decide: async () => {},
		goOnPaid: async () => {},
		stopWaiting: async () => {},
		answer: async () => {},
		answerOffer: async () => {},
		workIn: async () => {},
		leave: async () => {},
		openStep: async () => ({ input: null, output: null }),
		stopRunning: async () => {},
	},
	agent: ELIA.name,
	look: ELIA.look,
	offline: false,
	computer: PORTATILE.name,
	folders: undefined,
	chooser: undefined,
	sending: new Set(),
	refused: new Map(),
	yours: true,
	openModels: () => {},
	openChanges: () => {},
	openLink: () => {},
	stopped: undefined,
	resumesAt: null,
	helpers: [{ helper: "h1", steps: 4, doing: "read" }],
	tasks: new Map(),
	behind: [
		{ id: "h1", kind: "task", label: "photos", since: AT, wakes: true },
		{ id: "b1", kind: "bash", label: "pnpm --filter catalogo dev --port 4321", since: AT, wakes: false },
	],
	stopping: new Set(),
	...more,
});

const With = ({ value, children }: { value?: Partial<Live>; children: ReactNode }) => (
	<LiveContext value={live(value)}>{children}</LiveContext>
);

const REVIEW: Listed = {
	files: [
		{
			path: "src/prenota/disponibilita.ts",
			from: null,
			state: "changed",
			added: 2,
			removed: 1,
			content: "text",
		},
		{ path: "src/pagine/contatti.tsx", from: null, state: "added", added: 12, removed: 0, content: "text" },
		{
			path: "foto/studio.png",
			from: "foto/vecchia.png",
			state: "renamed",
			added: null,
			removed: null,
			content: "picture",
		},
		{ path: "dati.bin", from: null, state: "removed", added: null, removed: null, content: "binary" },
	],
	unsaved: [{ path: "appunti.txt", from: null, state: "added", added: 2, removed: 0, content: "text" }],
	more: 3,
	described: {
		summary: "Le visite ora si salvano con l'ora di Roma.",
		parts: [{ title: "Orari", why: "Le 15 venivano salvate come 14.", files: ["src/prenota/disponibilita.ts"] }],
	},
	branch: {
		name: "vera/visite",
		into: "main",
		ahead: 2,
		commits: 2,
		commit: "4f2a9c1e",
		squashed: false,
		rewritten: null,
		published: null,
	},
	in_place: false,
};

const DIFF: FileDiff = {
	hunks: [
		{
			old: 8,
			new: 8,
			lines: [
				{ kind: "same", text: "export async function prenota(giorno: string, ora: string) {", cut: false },
				{ kind: "removed", text: '  const inizio = new Date(giorno + "T" + ora)', cut: false },
				{ kind: "added", text: '  const inizio = inZona(giorno, ora, "Europe/Rome")', cut: false },
				{ kind: "same", text: "  return calendario.scrivi({ inizio })", cut: false },
			],
		},
	],
	folded: true,
	cut: false,
	unknown_before: false,
	size_before: 400,
	size: 420,
	before: null,
	after: null,
};

/** What a job changed, beside its conversation. */
function Changes({ asleep }: { asleep?: boolean }) {
	return (
		<Review
			loaded={{ review: REVIEW, at: AT }}
			failed={false}
			onRetry={() => {}}
			agent={asleep ? "Ada" : ELIA.name}
			face={ELIA.look}
			asleep={!!asleep}
			file={async () => (asleep ? null : DIFF)}
			checks={[
				{ command: "pnpm test", ok: true, output: "14 passed", stale: false },
				{ command: "pnpm lint", ok: false, output: "1 error", stale: true },
			]}
			comments={[
				{
					id: "c1",
					path: "src/prenota/disponibilita.ts",
					line: 9,
					removed: false,
					quote: ['  const inizio = inZona(giorno, ora, "Europe/Rome")'],
					text: "Vale anche d'estate?",
					answer: "Sì, la zona considera l'ora legale.",
				},
			]}
			drafts={[]}
			onDrafts={() => {}}
			onSend={async () => {}}
			yours
			merging={false}
			onMerge={() => {}}
			publishing={false}
			onPublish={() => {}}
			onOpenLink={() => {}}
			onCatchUp={() => {}}
			onClose={() => {}}
		/>
	);
}

/** What an agent does inside a conversation, in every state. */
export function WorkStates() {
	const say = useWords(all);
	const query = {
		id: "q1",
		text: say.question,
		header: null,
		options: [
			{ label: say.first, description: say.why },
			{ label: say.second, description: null },
		],
		multi: false,
		recommended: 0,
	};
	const many = {
		id: "q2",
		text: say.which,
		header: null,
		options: [
			{ label: say.italian, description: null },
			{ label: say.english, description: null },
		],
		multi: true,
		recommended: null,
	};
	const from = { account: "luca", device: "Telefono di Luca" };
	const closed = (how: Closed["how"], by: Closed["by"] = from): Closed => ({ how, by, at: AT });
	const person = (id: string, text: string): Message => ({
		id,
		author: { kind: "person", id: "luca" },
		at: AT,
		text,
		state: { over: "done" },
		files: [],
		sending: null,
	});
	const marks = new Map<string, Mark>([
		["p1", "pending"],
		["p2", "queued"],
		["p3", "held"],
		["p4", "unread"],
		["p5", "aside"],
	]);
	return (
		<>
			<NowLine
				agent={ELIA}
				state="working"
				now={{
					computer: PORTATILE,
					without: null,
					working: true,
					doing: { tool: "bash", intent: say.intent },
					helpers: [],
				}}
			/>
			{(["none_yet", "removed", "limited"] as const).map((without) => (
				<ComputerLines
					key={without}
					agent="Elia"
					computers={[]}
					now={{ computer: null, without, working: false, doing: null, helpers: [] }}
				/>
			))}
			<ComputerLines
				agent="Elia"
				computers={[PORTATILE]}
				now={{
					computer: { ...PORTATILE, on: false, missing: { missing: "bubblewrap" } },
					without: null,
					working: false,
					doing: null,
					helpers: [],
				}}
			/>
			<With>
				<Segment
					items={[
						step("s1", "bash", say.intent, true),
						step("s2", "edit", say.fix, false),
						step("s3", "read", null, true, true),
						work({ did: "helper", helper: "h1", kind: "task", about: say.helper, state: "working" }),
						work({ did: "helper", helper: "h2", kind: "task", about: say.other, state: "failed" }),
					]}
				/>
				<Segment items={[step("s4", "bash", say.intent, null)]} />
				<Behind />
				<Segment items={[work({ did: "changed", files: 4, added: 14, removed: 1 })]} />
			</With>
			<Changes />
			<Changes asleep />
			<With>
				<Segment
					items={[
						request("r1", permission()),
						request("r2", permission({ call: "bash: pnpm release", cut: "0".repeat(64) })),
						request("r3", permission({ cut: "", reaches: ["/home/luca/.ssh"], call: "read" })),
						request("r4", { kind: "question", questions: [query, many] }),
					]}
				/>
			</With>
			<With value={{ offline: true, sending: new Set(["r5"]) }}>
				<Segment items={[request("r5", permission({ call: "bash: pnpm deploy" }))]} />
			</With>
			{/* A folder proposed, worked on in a copy or as it is, and one the computer does not share. */}
			<With
				value={{
					folders: {
						computer: "c1",
						shared: [
							{ path: "/Users/luca/Sites/catalogo", copy: true },
							{ path: "/Users/luca/Preventivi", copy: false },
						],
					},
				}}
			>
				<Segment
					items={[
						request("f1", { kind: "folder", name: "catalogo", path: "Sites/catalogo", copy: true }),
						request("f2", { kind: "folder", name: "Preventivi", path: "luca/Preventivi", copy: false }),
						request("f3", { kind: "folder", name: "Foto", path: null, copy: false }),
						request(
							"f4",
							{ kind: "folder", name: "catalogo", path: "Sites/catalogo", copy: true },
							closed({ kind: "decided", decision: "allow" }),
						),
						request(
							"f5",
							{ kind: "folder", name: "Foto", path: null, copy: false },
							closed({ kind: "decided", decision: "deny" }),
						),
					]}
				/>
			</With>
			{/* A rule proposed, given and declined, and one whose answer is on its way. */}
			<With>
				<Segment
					items={[
						work({
							did: "offer",
							request: "o1",
							act: { act: "command", line: "pnpm test --filter catalogo" },
							folder: "catalogo",
							until: AT,
							given: null,
						}),
						work({
							did: "offer",
							request: "o2",
							act: { act: "change", file: "src/catalogo.ts" },
							folder: "catalogo",
							until: AT,
							given: true,
						}),
						work({
							did: "offer",
							request: "o3",
							act: { act: "command", line: "ls" },
							folder: "catalogo",
							until: AT,
							given: false,
						}),
					]}
				/>
			</With>
			<With value={{ offline: true, sending: new Set(["o4"]) }}>
				<Segment
					items={[
						work({
							did: "offer",
							request: "o4",
							act: { act: "command", line: "make check" },
							folder: "catalogo",
							until: AT,
							given: null,
						}),
					]}
				/>
			</With>
			<With>
				<Segment
					items={[
						work({ did: "mode", mode: "auto", by: "luca" }),
						request(
							"r11",
							permission({
								call: "bash: pnpm publish --access public",
								input: '{"command":"pnpm publish --access public"}',
								why: { by: "leaves", kind: "publication" },
							}),
						),
						work({ did: "mode", mode: "yolo", by: "luca" }),
					]}
				/>
			</With>
			{(["auto", "yolo", "ask"] as const).map((mode) => (
				<MessageField
					key={mode}
					label={say.message}
					value=""
					onChange={() => {}}
					onSend={() => {}}
					before={<ModeMenu mode={mode} onMode={() => {}} />}
				/>
			))}
			<With>
				<Segment
					items={[
						request("r6", permission(), closed({ kind: "decided", decision: "allow" })),
						request("r7", permission(), closed({ kind: "decided", decision: "deny" })),
						request(
							"r8",
							{ kind: "question", questions: [query] },
							closed({ kind: "answered", answers: [{ id: "q1", chosen: [say.first], other: null }] }),
						),
						request("r9", permission(), closed({ kind: "withdrawn" }, null)),
						request("r10", { kind: "unknown" }),
						work({ did: "stop", by: "luca" }),
						work({
							did: "turn",
							ending: "failed",
							error: "the model did not answer",
							model: "anthropic/claude-sonnet-5-6",
							usage: {
								input: 1,
								output: 1,
								cache_read: 0,
								cache_write: 0,
								helpers: 0,
								cost_micros: 420000,
								premium_hundredths: 0,
							},
							paid: "key",
						}),
						work({
							did: "turn",
							ending: "done",
							error: null,
							model: "anthropic/claude-sonnet-5-6",
							usage: {
								input: 1,
								output: 1,
								cache_read: 0,
								cache_write: 0,
								helpers: 0,
								cost_micros: 420000,
								premium_hundredths: 0,
							},
							paid: "account",
						}),
						...NOTICES.map((notice) => work({ did: "notice", notice })),
						work({
							did: "runs_later",
							files: [
								{ path: "package.json", at: AT / 1000, aside: null },
								{ path: ".git/hooks/pre-commit", at: AT / 1000, aside: ".git/hooks/pre-commit.vera" },
							],
						}),
						work({ did: "unknown" }),
					]}
				/>
			</With>
			<Messages
				agent="Elia"
				face={ELIA.look}
				messages={[...marks.keys()].map((id) => person(id, say.ask))}
				marked={{ marks, leaving: new Set(), onSendNow: () => {}, onTakeBack: () => {} }}
			/>
			<MessageField
				label={say.message}
				placeholder={say.write}
				value=""
				onChange={() => {}}
				onSend={() => {}}
				stop={{ label: say.stop, shortcut: "Control+.", onStop: () => {} }}
			/>
			{/* Every shape of request the runner can send, from the runner's own list. Each says which it is, so that no
			    two cards of the page have the same name. */}
			{shapes.map((shape) => {
				const ask = shape.ask as Ask;
				const named: Ask =
					ask.kind === "question"
						? {
								...ask,
								questions: ask.questions.map((one) => ({ ...one, text: `${shape.name}: ${one.text}` })),
							}
						: ask;
				return (
					<With key={shape.name} value={{ agent: `${ELIA.name} (${shape.name})` }}>
						<Request request={shape.name} ask={named} closed={null} tool={shape.tool} />
					</With>
				);
			})}
		</>
	);
}
