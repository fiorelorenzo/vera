import type { Account, Agent, Listing, SpaceId, Standing } from "@vera/client";
import { Dialog, Field, Icon, type IconName, useWords, words } from "@vera/ui";
import { useEffect, useRef, useState } from "react";
import { Devices } from "./Devices";
import { Models } from "./Models";
import { Permissions } from "./Permissions";
import type { SettingsPage } from "./route";
import look from "./Settings.module.css";
import type { ThisComputerState } from "./ThisComputer";
import { Ways } from "./Ways";

const all = words({
	it: {
		pages: "Pagine delle impostazioni",
		search: "Cerca",
		none: "Nessuna pagina parla di questo.",
		licences: "Licenze di terze parti",
		models: "Modelli e account",
		modelsMore:
			"abbonamento claude chatgpt gemini copilot chiave api fornitore accesso limite consumo piano team veloce equilibrato migliore riserva revisore controllo",
		devices: "Dispositivi",
		devicesMore: "computer telefono scollega esci sessione collega codice",
		ways: "Accesso",
		waysMore: "impronta passkey google password email account entrare codici",
		permissions: "Permessi",
		permissionsMore: "auto yolo chiedi autorizzazioni comandi",
	},
	en: {
		pages: "Settings pages",
		search: "Search",
		none: "No page is about this.",
		licences: "Third-party licences",
		models: "Models and accounts",
		modelsMore:
			"subscription claude chatgpt gemini copilot api key provider sign in limit usage plan team fast balanced best reserve reviewer check",
		devices: "Devices",
		devicesMore: "computer phone sign out session connect code",
		ways: "Signing in",
		waysMore: "fingerprint passkey google password email account codes",
		permissions: "Permissions",
		permissionsMore: "auto yolo ask commands",
	},
});

const PAGES = ["models", "devices", "ways", "permissions"] as const satisfies readonly SettingsPage[];
const ICONS: Record<SettingsPage, IconName> = {
	models: "key",
	devices: "laptop",
	ways: "person",
	permissions: "shield",
};

/** The pages of settings, each with its name and the other words it is found by. */
export function useSettingsPages() {
	const say = useWords(all);
	return PAGES.map((id) => ({ id, name: say[id], more: say[`${id}More`], icon: ICONS[id] }));
}

/** One place for settings: the list of pages beside the page where there is room, one at a time where there is not. */
export function Settings({
	page,
	team,
	onPage,
	list,
	agents,
	drafts,
	standing,
	computer,
	me,
}: {
	/** Nothing is the list itself, and where there is room for both, the first page. */
	page: SettingsPage | null;
	/** Whose yes the person was sent to, on the page of models. */
	team: SpaceId | undefined;
	onPage(page: SettingsPage): void;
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
	const asked = search.trim().toLocaleLowerCase();
	const found = PAGES.filter((id) => `${say[id]} ${say[`${id}More`]}`.toLocaleLowerCase().includes(asked));
	const shown = page ?? "models";

	// Read apart from the app, for they are long. A build that is given to nobody has none, and no line for them.
	const [notices, setNotices] = useState("");
	const [reading, setReading] = useState(false);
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

	return (
		<div className={look.settings} data-page={page ? "" : undefined}>
			<nav className={look.pages} aria-label={say.pages} data-settings-pages>
				<Field type="search" label={say.search} value={search} onChange={setSearch} />
				<ul>
					{found.map((id) => (
						<li key={id}>
							<button type="button" aria-current={id === shown ? "page" : undefined} onClick={() => onPage(id)}>
								<Icon name={ICONS[id]} />
								{say[id]}
							</button>
						</li>
					))}
				</ul>
				{found.length === 0 && <p role="status">{say.none}</p>}
				{notices && (
					<button type="button" className={look.licences} onClick={() => setReading(true)}>
						{say.licences}
					</button>
				)}
				<Dialog open={reading} onClose={() => setReading(false)} title={say.licences}>
					<pre className={look.notices} lang="en">
						{notices}
					</pre>
				</Dialog>
			</nav>
			<section className={look.page} aria-labelledby="settings-page">
				<h2 id="settings-page" ref={heading} tabIndex={-1}>
					{say[shown]}
				</h2>
				{shown === "models" ? (
					<Models spaces={list.spaces} agents={agents} team={team} />
				) : shown === "devices" ? (
					<Devices list={list} drafts={drafts} standing={standing} computer={computer} me={me} />
				) : shown === "ways" ? (
					<Ways me={me} />
				) : (
					<Permissions />
				)}
			</section>
		</div>
	);
}
