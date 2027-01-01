/** The one way a packet is used: lent, opened in a fresh space, and sealed again as the site left it. */
import { again, type Box, type Cdp, openBox } from "./box";
import { judge, type Look, own, ours, sentTo, type Site, type State } from "./packet";
import { capture, newSpace, Page, restore, type View } from "./space";
import type { Checked, Vault } from "./vault";

/** `in` and `out` are what the site showed to the person and to a stranger when it was connected. */
export type Packet = { state: State; view: View; in: Look; out: Look; via: boolean; hosts: string[] };
export type Opened = { cdp: Cdp; context: string; page: Page; look: Look; signed: boolean | null };

export const originsOf = (state: State, more: Iterable<string> = []) => [...new Set([...Object.keys(state.stores), ...more])];

/**
 * Opens `packet` in a space of `cdp`, goes to the site, lets `use` work there and returns what the site left.
 * With no `context` of its own it makes a fresh space and takes it away after.
 */
export async function inSpace<T>(cdp: Cdp, site: Site, packet: Packet, use?: (opened: Opened) => Promise<T>, context?: string) {
	const space = context ?? (await newSpace(cdp));
	// Where the pages went: a sign-in renewed through another site passes from there.
	const visited = new Set<string>();
	const targets = new Set<string>();
	const off = cdp.listen((method, p) => {
		if (method === "Network.requestWillBeSent" && p.type === "Document" && targets.has(p.frameId) && p.request.url.startsWith("http")) visited.add(new URL(p.request.url).origin);
	});
	try {
		await restore(cdp, space, packet.state);
		const page = await Page.open(cdp, space, packet.view);
		targets.add(page.target);
		const look = await page.go(site.url);
		const signed = judge(look, packet.in, packet.out);
		const result = use && (await use({ cdp, context: space, page, look, signed }));
		const hosts = [...new Set([...packet.hosts, ...[...visited].map(o => new URL(o).hostname).filter(h => !ours(site, h))])];
		const belongs = (origin: string) => ours(site, new URL(origin).hostname) || (packet.via && hosts.includes(new URL(origin).hostname));
		// Closed before what it kept is read: its memory is not needed for that.
		await page.close();
		const state = await capture(cdp, space, originsOf(packet.state, visited).filter(belongs), c => own(site, c) || (packet.via && sentTo(hosts, c)));
		return { signed, look, result, packet: { ...packet, state, hosts } };
	} finally {
		off();
		if (context === undefined) await cdp.send("Target.disposeBrowserContext", { browserContextId: space }).catch(() => {});
	}
}

export function load(vault: Vault, person: string, site: string): Packet | null {
	const data = vault.unseal(person, site, "packet");
	return data && JSON.parse(data.toString());
}
export const save = (vault: Vault, person: string, site: string, packet: Packet) => vault.seal(person, site, "packet", Buffer.from(JSON.stringify(packet)));

/**
 * Lends the packet of a site, opens it and seals what comes back. A site with a folder of its own gets a browser on
 * that folder; the others a fresh space in `box`, or in a browser started for this. What a site shows to a visitor it
 * does not know is not sealed over the access.
 */
export async function withPacket<T>(vault: Vault, person: string, site: Site, use?: (opened: Opened) => Promise<T>, box?: Box) {
	return vault.lend(person, site.id, async () => {
		const packet = load(vault, person, site.id);
		if (!packet) throw new Error(`${site.name} is not connected`);
		const folder = vault.unseal(person, site.id, "folder") ?? undefined;
		const browser = folder ? await openBox(vault, site.url, { folder }) : (box ?? (await openBox(vault, site.url)));
		try {
			const got = await inSpace(browser.cdp, site, packet, use, folder ? "" : undefined);
			let bytes = vault.meta(person, site.id)!.bytes;
			if (got.signed !== false) {
				bytes = save(vault, person, site.id, got.packet);
				if (folder) bytes += vault.seal(person, site.id, "folder", (await browser.close(true))!);
				vault.note(person, site.id, { ...vault.meta(person, site.id)!, bytes });
			}
			return { signed: got.signed, look: got.look, result: got.result, bytes };
		} finally {
			// Closing what is closed does nothing.
			if (folder || !box) await browser.close();
		}
	});
}

export function record(vault: Vault, person: string, site: string, found: Checked["in"]) {
	const meta = vault.meta(person, site)!;
	vault.note(person, site, { ...meta, checks: [...meta.checks, { at: new Date().toISOString(), in: found, bytes: meta.bytes }] });
}

/** The repeat check: opens one page and writes down only whether the person is still in, and the size. */
export async function check(vault: Vault, person: string, site: Site, box?: Box) {
	const { signed, bytes, look } = await again(() => withPacket(vault, person, site, undefined, box));
	// A site in trouble, or asking to slow down, has not said that the person is out.
	const found = look.status >= 500 || look.status === 429 ? "failed" : signed;
	record(vault, person, site.id, found);
	return { signed: found, bytes };
}
