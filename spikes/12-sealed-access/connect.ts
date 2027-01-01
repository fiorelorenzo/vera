/**
 * Connecting a site. The person signs in on a browser with an empty folder; what it then holds is captured, the browser
 * is closed, and the smallest packet that opens the site in a fresh space is looked for and sealed.
 */
import { again, attempt, type Box, openBox } from "./box";
import { originsOf, inSpace, type Packet, save, withPacket } from "./open";
import { judge, keep, type Look, own, ours, partsOf, PARTS, sentTo, type Site, smallest, type State } from "./packet";
import { capture, newSpace, Page, restore, type View, VIEW } from "./space";
import type { Vault } from "./vault";

export type Connected = {
	/** "lost": the check itself ended the sign-in, so it has to be done again and everything is kept. */
	how: "packet" | "folder" | "lost";
	signed: boolean | null;
	picture?: Buffer;
	/** The person says the picture is not signed in: keep more. False when there is nothing more to keep. */
	more(): Promise<Connected | false>;
};

/** `moved` is told where the person's page is, origin and path, each time it changes: a site may leave by itself. */
export const signIn = (vault: Vault, person: string, site: Site, view = VIEW, moved: (at: string) => void = () => {}) =>
	again(async () => {
		const box = await openBox(vault, site.url);
		// A site that does not answer must not leave a browser open, and the others waiting for it.
		return started(vault, person, site, view, box, moved).catch(async e => {
			await box.close();
			throw e;
		});
	});

async function started(vault: Vault, person: string, site: Site, view: View, box: Box, moved: (at: string) => void) {
	const { cdp } = box;
	const origins = new Set<string>();
	const tops = new Set<string>();
	/** Where each window is, the last opened last. */
	const windows = new Map<string, string>();
	let at = "";
	const note = (url: string) => {
		const to = URL.parse(url);
		if (to?.protocol.startsWith("http")) origins.add(to.origin);
		return to?.protocol.startsWith("http") ? to.origin + to.pathname : "";
	};
	const show = () => {
		const now = [...windows.values()].at(-1) ?? "";
		if (now && now !== at) moved((at = now));
	};
	cdp.listen((method, p) => {
		// Popups too: a sign-in through another site often opens one.
		if ((method === "Target.targetCreated" || method === "Target.targetInfoChanged") && p.targetInfo.type === "page") {
			tops.add(p.targetInfo.targetId);
			const to = note(p.targetInfo.url);
			if (to) windows.set(p.targetInfo.targetId, to), show();
		}
		if (method === "Target.targetDestroyed" && windows.delete(p.targetId)) show();
		if (method === "Network.requestWillBeSent" && p.type === "Document" && tops.has(p.frameId)) note(p.request.url);
	});
	await cdp.send("Target.setDiscoverTargets", { discover: true });
	const { targetInfos } = await cdp.send("Target.getTargets");
	const page = await Page.attach(cdp, targetInfos.find((t: any) => t.type === "page").targetId, view);
	tops.add(page.target);
	// The person sees the page as it loads: nothing has to wait for it to be still.
	await page.navigate(site.url);

	/**
	 * The person says they are in. Returns why not to go on, or what was made of it. `anyway` when the page cannot
	 * tell, and only their eyes can.
	 */
	const finish = async ({ anyway = false } = {}): Promise<Connected | { stay: "stranger" | "refused"; status: number }> => {
		// A heavy site takes hundreds of MB for each of its pages: never two at once. Theirs gives way to the
		// stranger's, and comes back.
		const { targetInfos } = await cdp.send("Target.getTargets");
		for (const t of targetInfos) if (t.type === "page" && t.targetId !== page.target) await cdp.send("Target.closeTarget", { targetId: t.targetId });
		// Leaving a page frees its memory only when somebody sweeps: before the next heavy one, not some time after.
		const leave = async () => {
			await page.navigate("about:blank");
			await page.send("HeapProfiler.collectGarbage", {}, 30_000);
		};
		await leave();
		const empty = await newSpace(cdp);
		const stranger = await Page.open(cdp, empty, view);
		const outLook = await stranger.go(site.url);
		await cdp.send("Target.disposeBrowserContext", { browserContextId: empty });
		const inLook = await page.go(site.url);
		if (inLook.status >= 400) return { stay: "refused", status: inLook.status };
		if (judge(inLook, inLook, outLook) === null && !anyway) return { stay: "stranger", status: inLook.status };
		const hosts = [...new Set([...origins].map(o => new URL(o).hostname).filter(h => !ours(site, h)))];
		await leave();
		const full = await capture(cdp, "", [...origins].filter(o => ours(site, new URL(o).hostname) || hosts.includes(new URL(o).hostname)), c => own(site, c) || sentTo(hosts, c));
		// Should the folder be what is kept, it holds no cookie that is not the site's or its sign-in's.
		await cdp.send("Storage.clearCookies");
		await restore(cdp, "", { cookies: full.cookies, stores: {} });
		const profile = (await box.close(true))!;
		return again(() => keepIt(vault, person, site, { state: full, view, in: inLook, out: outLook, via: false, hosts }, profile));
	};
	return {
		box,
		page,
		// A check that fails closes its browser: one left open would keep every later one waiting.
		finish: (how?: Parameters<typeof finish>[0]) =>
			finish(how).catch(async e => {
				await box.close();
				throw e;
			}),
		cancel: () => box.close(),
	};
}

/** Looks for the smallest packet, seals it and takes the picture the person judges. */
async function keepIt(vault: Vault, person: string, site: Site, full: Packet, profile: Buffer): Promise<Connected> {
	const before = vault.meta(person, site.id);
	const checks = before?.checks ?? [];
	const seal = async (packet: Packet, folder: Buffer | null, keepAll: boolean, again?: () => Promise<Connected | false>, box?: Box): Promise<Connected> => {
		await vault.lend(person, site.id, async () => {
			// What was given up is not sealed after all.
			attempt.getStore()?.throwIfAborted();
			vault.remove(person, site.id);
			let bytes = save(vault, person, site.id, packet);
			if (folder) bytes += vault.seal(person, site.id, "folder", folder);
			vault.note(person, site.id, { connected: new Date().toISOString(), parts: partsOf(packet.state), via: packet.via, folder: !!folder, keepAll, bytes, checks });
		});
		// A moment more than the check needs: the person has to see the page as it ends up.
		const shown = await withPacket(vault, person, site, async ({ page }) => (await Bun.sleep(2000), page.picture()), box);
		return { how: folder ? "folder" : "packet", signed: shown.signed, picture: shown.result!, more: again ?? (async () => false) };
	};
	const hasVia = full.state.cookies.some(c => !own(site, c)) || originsOf(full.state).some(o => !ours(site, new URL(o).hostname));
	/** The last thing that can be tried: the whole folder of the browser it was signed in with. */
	const asFolder = async (state: State): Promise<Connected | false> => {
		const packet = { ...full, state: keep(site, state, PARTS, hasVia), via: hasVia };
		const probe = await openBox(vault, site.url, { folder: profile });
		// Session cookies are not written in a folder: they go back from the packet.
		const got = await inSpace(probe.cdp, site, packet, undefined, "").finally(() => probe.close());
		return got.signed === false ? false : seal(packet, profile, false);
	};
	const none = (): Connected => (vault.remove(person, site.id), { how: "folder", signed: false, more: async () => false });

	// Where the page cannot tell, the search has nothing to go by: everything is kept.
	const blind = judge(full.in, full.in, full.out) === null;
	const box = await openBox(vault, site.url);
	let found: Awaited<ReturnType<typeof smallest>>;
	try {
		const probe = async (state: State) => {
			const got = await inSpace(box.cdp, site, { ...full, state, via: hasVia });
			return { ok: got.signed === true, state: got.packet.state };
		};
		if (blind || before?.keepAll) {
			const state = keep(site, full.state, PARTS, hasVia);
			found = { how: "packet", packet: state, via: hasVia, all: state };
		} else found = await smallest(site, full.state, probe);
		if (found.how === "packet") {
			const { all, via, packet } = found;
			// Everything of the site. Of another site only what the search found it cannot do without.
			const whole = () => seal({ ...full, state: keep(site, all, PARTS, via), via }, null, true, () => asFolder(all));
			const less = partsOf(packet).join() !== partsOf(keep(site, all, PARTS, via)).join();
			return await seal({ ...full, state: packet, via }, null, blind || !!before?.keepAll, less ? whole : () => asFolder(all), box);
		}
	} finally {
		await box.close();
	}
	if (found.how === "folder") return (await asFolder(found.all)) || none();
	vault.note(person, site.id, { connected: "", parts: [], via: false, folder: false, keepAll: true, bytes: 0, checks });
	return { how: "lost", signed: false, more: async () => false };
}
