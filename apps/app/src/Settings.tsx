import type { Account, Agent, ConversationId, Listing, SpaceId, Standing } from "@vera/client";
import { Face, Field, Icon, type IconName, plural, useWords, words } from "@vera/ui";
import { type RefObject, useEffect, useRef, useState } from "react";
import { Devices } from "./Devices";
import { Models } from "./Models";
import { Permissions } from "./Permissions";
import type { SettingsPage } from "./route";
import look from "./Settings.module.css";
import type { ThisComputerState } from "./ThisComputer";
import { Ways } from "./Ways";

const all = words({
	it: {
		title: "Impostazioni",
		app: "Vera",
		pages: "Pagine delle impostazioni",
		toApp: "Torna a Vera",
		toList: "Torna alle impostazioni",
		search: "Cerca",
		found: "Risultati",
		none: "Nessun risultato.",
		licences: "Licenze di terze parti",
		waits: "{name} aspetta te",
		requests: plural({ one: "{n} richiesta per te", other: "{n} richieste per te" }),
		another: "Aggiungi un altro account",
		models: "Modelli",
		modelsMore:
			"account abbonamento claude chatgpt gemini copilot chiave api fornitore accesso limite consumo piano team veloce equilibrato migliore riserva revisore controllo",
		devices: "Dispositivi",
		devicesMore: "computer telefono scollega esci sessione collega codice cartella",
		ways: "Accesso",
		waysMore: "impronta passkey google password email account entrare codici",
		permissions: "Permessi",
		permissionsMore: "auto yolo chiedi autorizzazioni comandi regole",
		connect: "Collega un account",
		speed: "Veloce o migliore",
		kinds: "Scegli un modello per ogni lavoro",
		paid: "Continuare a consumo quando i piani finiscono",
		teams: "Usare i tuoi account nei team",
		computers: "Collega un computer",
		finger: "Entra con l'impronta",
		codes: "Codici di recupero",
		auto: "Auto: chiede solo quando serve",
		yolo: "Yolo: lavora senza chiedere",
		ask: "Chiedi: aspetta il tuo sì",
		rules: "Le regole: cosa passa senza chiedere",
	},
	en: {
		title: "Settings",
		app: "Vera",
		pages: "Settings pages",
		toApp: "Back to Vera",
		toList: "Back to Settings",
		search: "Search",
		found: "Results",
		none: "Nothing found.",
		licences: "Third-party licences",
		waits: "{name} is waiting for you",
		requests: plural({ one: "{n} request for you", other: "{n} requests for you" }),
		another: "Add another account",
		models: "Models",
		modelsMore:
			"account subscription claude chatgpt gemini copilot api key provider sign in limit usage plan team fast balanced best reserve reviewer check",
		devices: "Devices",
		devicesMore: "computer phone sign out session connect code folder",
		ways: "Signing in",
		waysMore: "fingerprint passkey google password email account codes",
		permissions: "Permissions",
		permissionsMore: "auto yolo ask commands rules",
		connect: "Connect an account",
		speed: "Fast or better",
		kinds: "Choose a model for each kind of work",
		paid: "Go on paying by use when plans run out",
		teams: "Use your accounts in teams",
		computers: "Connect a computer",
		finger: "Get in with your fingerprint",
		codes: "Recovery codes",
		auto: "Auto: asks only when it matters",
		yolo: "Yolo: works without asking",
		ask: "Ask: waits for your yes",
		rules: "Rules: what passes without asking",
	},
});

const PAGES = ["models", "devices", "ways", "permissions"] as const satisfies readonly SettingsPage[];
type Listed = (typeof PAGES)[number];
const ICONS: Record<Listed, IconName> = {
	models: "key",
	devices: "laptop",
	ways: "person",
	permissions: "shield",
};

/** The things of the pages that are looked for by name: each is marked on its page as `data-setting`. */
const THINGS = {
	connect: "models",
	another: "models",
	speed: "models",
	kinds: "models",
	paid: "models",
	teams: "models",
	computers: "devices",
	finger: "ways",
	codes: "ways",
	auto: "permissions",
	yolo: "permissions",
	ask: "permissions",
	rules: "permissions",
} as const satisfies Record<string, Listed>;
export type Thing = keyof typeof THINGS;

/** The pages of settings, each with its name and the other words it is found by. */
export function useSettingsPages() {
	const say = useWords(all);
	return PAGES.map((id) => ({ id, name: say[id], more: say[`${id}More`], icon: ICONS[id] }));
}

/**
 * Settings are a place: the sections in one column and the page beside them where there is room, one at a time where
 * there is not. One way back, at the top left, that says where it goes.
 */
export function Settings({
	page,
	deep,
	team,
	onPage,
	onLeave,
	onTalk,
	list,
	agents,
	drafts,
	standing,
	computer,
	me,
}: {
	/** Nothing is the list itself, and where there is room for both, the first page. */
	page: SettingsPage | null;
	/** The list is a step behind the page: back goes to it. */
	deep: boolean;
	/** Whose yes the person was sent to, on the page of models. */
	team: SpaceId | undefined;
	/** `push` where the list is left behind, so that back comes to it. */
	onPage(page: SettingsPage, push: boolean): void;
	onLeave(): void;
	onTalk(conversation: ConversationId): void;
	list: Listing;
	agents: readonly Agent[];
	/** Fields with something begun and not sent. */
	drafts: number;
	standing: Standing;
	computer: ThisComputerState;
	/** Who is signed in, once read. */
	me: Account | undefined;
}) {
	const say = useWords(all);
	const [search, setSearch] = useState("");
	const terms = search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
	const matches = (text: string) => terms.every((term) => text.toLocaleLowerCase().includes(term));
	const things = (Object.keys(THINGS) as Thing[]).filter((thing) => matches(`${say[thing]} ${say[THINGS[thing]]}`));
	// A page found only by its other words has no thing of its own to point at.
	const results = terms.length
		? [
				...things.map((thing) => ({ key: thing, page: THINGS[thing] as Listed, thing, line: say[thing] })),
				...PAGES.filter(
					(id) => matches(`${say[id]} ${say[`${id}More`]}`) && !things.some((thing) => THINGS[thing] === id),
				).map((id) => ({ key: id, page: id, thing: undefined, line: undefined })),
			]
		: [];
	const shown = page ?? "models";
	const [sought, setSought] = useState<{ thing: Thing }>();

	// Read apart from the app, for they are long. A build that is given to nobody has none, and no line for them.
	const [notices, setNotices] = useState("");
	useEffect(() => {
		import("virtual:notices").then(
			(found) => setNotices(found.default),
			() => {},
		);
	}, []);

	// A page chosen is read from its name.
	const heading = useRef<HTMLHeadingElement>(null);
	useEffect(() => {
		if (page) heading.current?.focus();
	}, [page]);
	const body = useRef<HTMLElement>(null);
	usePointedAt(body, sought);

	// The bar of the app, which says who waits, is not here: it is said beside the way back, and leads there.
	const asks = list.conversations.filter((talk) => talk.stands === "asks" && talk.yours);
	const asker = agents.find((one) => one.id === asks[0]?.agent);
	const waiting = asks[0] && (
		<button type="button" className={look.waiting} onClick={() => asks[0] && onTalk(asks[0].id)}>
			{asker && <Face look={asker.look} state="waiting" size="small" />}
			{asks.length === 1 && asker ? say.waits.replace("{name}", asker.name) : say.requests(asks.length)}
		</button>
	);

	const go = (to: SettingsPage, thing?: Thing) => {
		// With the page not on the screen, the list is the only thing on it and is left behind.
		onPage(to, !body.current?.offsetParent);
		setSought(thing && { thing });
	};

	return (
		<div className={look.settings} data-page={page ? "" : undefined}>
			<nav className={look.pages} aria-label={say.pages} data-settings-pages>
				<button type="button" className={look.back} aria-label={say.toApp} data-way-back onClick={onLeave}>
					<Icon name="back" />
					{say.app}
				</button>
				{waiting}
				<p className={look.title} aria-hidden="true">
					{say.title}
				</p>
				{/* Escape empties the field first, and only then goes back. */}
				<Field
					type="search"
					label={say.search}
					value={search}
					onChange={setSearch}
					onKeyDown={(event) => {
						if (event.key !== "Escape" || !search) return;
						event.preventDefault();
						setSearch("");
					}}
				/>
				{results.length > 0 && (
					<ul className={look.results} aria-label={say.found}>
						{results.map((result) => (
							<li key={result.key}>
								<button type="button" onClick={() => go(result.page, result.thing)}>
									<Icon name={ICONS[result.page]} />
									<span>
										{say[result.page]}
										{result.line && <small> {result.line}</small>}
									</span>
								</button>
							</li>
						))}
					</ul>
				)}
				{terms.length > 0 && results.length === 0 && <p role="status">{say.none}</p>}
				<ul className={look.sections}>
					{PAGES.map((id) => (
						<li key={id}>
							<button type="button" aria-current={id === shown ? "page" : undefined} onClick={() => go(id)}>
								<Icon name={ICONS[id]} />
								{say[id]}
							</button>
						</li>
					))}
				</ul>
				{notices && (
					<button
						type="button"
						className={look.licences}
						aria-current={shown === "licences" ? "page" : undefined}
						onClick={() => go("licences")}
					>
						{say.licences}
					</button>
				)}
			</nav>
			<section ref={body} className={look.page} aria-labelledby="settings-page">
				{/* Where the sections are not beside it, the way back is here. */}
				<button
					type="button"
					className={`${look.back} ${look.phone}`}
					aria-label={deep ? say.toList : say.toApp}
					data-way-back
					onClick={() => (deep ? history.back() : onLeave())}
				>
					<Icon name="back" />
					{deep ? say.title : say.app}
				</button>
				{waiting && <div className={look.phoneOnly}>{waiting}</div>}
				<h2 id="settings-page" ref={heading} tabIndex={-1}>
					{say[shown]}
				</h2>
				{shown === "models" ? (
					<Models spaces={list.spaces} agents={agents} team={team} sought={sought?.thing} />
				) : shown === "devices" ? (
					<Devices list={list} drafts={drafts} standing={standing} computer={computer} me={me} />
				) : shown === "ways" ? (
					<Ways me={me} />
				) : shown === "permissions" ? (
					<Permissions />
				) : (
					<pre className={look.notices} lang="en">
						{notices}
					</pre>
				)}
			</section>
		</div>
	);
}

/** Brings into view what was searched for, once its page has drawn it, and marks it. */
function usePointedAt(page: RefObject<HTMLElement | null>, sought: { thing: Thing } | undefined) {
	useEffect(() => {
		const root = page.current;
		if (!root || !sought) return;
		let marked: HTMLElement | undefined;
		const look = () => {
			const found = root.querySelector<HTMLElement>(`[data-setting="${sought.thing}"]`);
			if (!found) return false;
			marked = found;
			found.dataset.found = "";
			found.scrollIntoView({ block: "center" });
			(found.matches("button, input") ? found : found.querySelector<HTMLElement>("button, input"))?.focus({
				preventScroll: true,
			});
			return true;
		};
		const drawn = new MutationObserver(() => look() && drawn.disconnect());
		if (!look()) drawn.observe(root, { childList: true, subtree: true });
		return () => {
			drawn.disconnect();
			delete marked?.dataset.found;
		};
	}, [page, sought]);
}
