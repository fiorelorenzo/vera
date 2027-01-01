import type { Listing, Standing } from "@vera/client";
import { Field, useWords, words } from "@vera/ui";
import { useEffect, useRef, useState } from "react";
import { Devices } from "./Devices";
import { Permissions } from "./Permissions";
import type { SettingsPage } from "./route";
import look from "./Settings.module.css";
import { Ways } from "./Ways";

const all = words({
	it: {
		pages: "Pagine delle impostazioni",
		search: "Cerca nelle impostazioni",
		none: "Nessuna pagina parla di questo.",
		devices: "Dispositivi",
		devicesMore: "computer telefono scollega esci sessione collega codice",
		ways: "Accesso",
		waysMore: "passkey google password email account entrare",
		permissions: "Permessi",
		permissionsMore: "auto yolo chiedi autorizzazioni modello comandi",
	},
	en: {
		pages: "Settings pages",
		search: "Search settings",
		none: "No page is about this.",
		devices: "Devices",
		devicesMore: "computer phone sign out session connect code",
		ways: "Signing in",
		waysMore: "passkey google password email account",
		permissions: "Permissions",
		permissionsMore: "auto yolo ask model commands",
	},
});

const PAGES = ["devices", "ways", "permissions"] as const satisfies readonly SettingsPage[];

/** One place for settings: the list of pages beside the page where there is room, one at a time where there is not. */
export function Settings({
	page,
	onPage,
	list,
	drafts,
	standing,
}: {
	/** Nothing is the list itself, and where there is room for both, the first page. */
	page: SettingsPage | null;
	onPage(page: SettingsPage): void;
	list: Listing;
	/** Fields with something begun and not sent. */
	drafts: number;
	standing: Standing;
}) {
	const say = useWords(all);
	const [search, setSearch] = useState("");
	const asked = search.trim().toLocaleLowerCase();
	const found = PAGES.filter((id) => `${say[id]} ${say[`${id}More`]}`.toLocaleLowerCase().includes(asked));
	const shown = page ?? "devices";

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
								{say[id]}
							</button>
						</li>
					))}
				</ul>
				{found.length === 0 && <p role="status">{say.none}</p>}
			</nav>
			<section className={look.page} aria-labelledby="settings-page">
				<h2 id="settings-page" ref={heading} tabIndex={-1}>
					{say[shown]}
				</h2>
				{shown === "devices" ? (
					<Devices list={list} drafts={drafts} standing={standing} />
				) : shown === "ways" ? (
					<Ways />
				) : (
					<Permissions />
				)}
			</section>
		</div>
	);
}
