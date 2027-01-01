/** What a packet is, which part of what a browser holds belongs to a site, and which part of that is enough. No browser here. */
export type Site = {
	id: string;
	name: string;
	url: string;
	domains: string[];
	/** Listed last, and said to be left out if the person prefers. */
	optional?: boolean;
	/** What the person should know before signing in there. */
	warning?: string;
};
export type Cookie = { name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean; sameSite?: string; priority?: string; sourceScheme?: string; sourcePort?: number; partitionKey?: { topLevelSite: string; hasCrossSiteAncestor: boolean } };
/** What one origin keeps. `held` counts what cannot be taken out of a browser. */
export type Store = { local: [string, string][]; idb: any[]; workers: { scope: string; script: string }[]; held: number };
export type State = { cookies: Cookie[]; stores: Record<string, Store> };
/** In the order they are added: what a site needs most often comes first. */
export const PARTS = ["cookies", "local", "idb", "workers"] as const;
export type Part = (typeof PARTS)[number];
/** What a page shows to someone, enough to tell a person who is in from a stranger. */
export type Look = { at: string; form: boolean; title: string; status: number };

const under = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);
export const ours = (site: Site, host: string) => site.domains.some(d => under(host, d));
/** A partitioned cookie belongs to the site it is partitioned under, whoever set it. */
export const own = (site: Site, c: Cookie) => ours(site, c.partitionKey ? new URL(c.partitionKey.topLevelSite).hostname : c.domain.replace(/^\./, ""));
/** A cookie that a sign-in service on the way, at one of these hosts, would receive. */
export const sentTo = (hosts: string[], c: Cookie) => !c.partitionKey && hosts.some(h => (c.domain.startsWith(".") ? under(h, c.domain.slice(1)) : h === c.domain));

export function keep(site: Site, state: State, parts: readonly Part[], via: boolean): State {
	const has = (p: Part) => parts.includes(p);
	const stores = Object.entries(state.stores)
		.filter(([origin]) => via || ours(site, new URL(origin).hostname))
		.map(([origin, s]) => [origin, { local: has("local") ? s.local : [], idb: has("idb") ? s.idb : [], workers: has("workers") ? s.workers : [], held: has("idb") ? s.held : 0 }] as const)
		.filter(([, s]) => s.local.length || s.idb.length || s.workers.length);
	return { cookies: has("cookies") ? state.cookies.filter(c => via || own(site, c)) : [], stores: Object.fromEntries(stores) };
}
export const partsOf = (s: State) => PARTS.filter(p => (p === "cookies" ? s.cookies.length : Object.values(s.stores).some(o => o[p].length)));
const cookieId = (c: Cookie) => `${c.name} ${c.domain} ${c.path} ${c.partitionKey?.topLevelSite ?? ""}`;
/** Which things are in it, never what is written in them. */
const shape = (s: State) => JSON.stringify([s.cookies.map(cookieId).sort(), Object.entries(s.stores).map(([o, v]) => [o, v.local.length, v.idb.length, v.workers.length]).sort()]);

/** After `sent` was used and became `got`: the new values of what was sent, and `base` for what was left out. */
export function merge(sent: State, got: State, base: State): State {
	const was = new Set(sent.cookies.map(cookieId)), now = new Set(got.cookies.map(cookieId));
	const cookies = [...got.cookies, ...base.cookies.filter(c => !was.has(cookieId(c)) && !now.has(cookieId(c)))];
	const stores: State["stores"] = {};
	for (const origin of new Set([...Object.keys(base.stores), ...Object.keys(got.stores)])) {
		const pick = <K extends "local" | "idb" | "workers">(k: K): Store[K] => {
			const fresh = got.stores[origin]?.[k] ?? ([] as Store[K]), old = base.stores[origin]?.[k] ?? ([] as Store[K]);
			return sent.stores[origin]?.[k].length || !old.length ? fresh : old;
		};
		stores[origin] = { local: pick("local"), idb: pick("idb"), workers: pick("workers"), held: got.stores[origin]?.held ?? 0 };
	}
	return { cookies, stores };
}

/** Signed in or not, by the first thing that differs between the person and a stranger. Null when nothing does. */
export function judge(now: Look, person: Look, stranger: Look): boolean | null {
	if (now.status >= 400) return false;
	for (const k of ["at", "form", "title"] as const) if (person[k] !== stranger[k]) return now[k] === person[k];
	return null;
}

export type Probe = (state: State) => Promise<{ ok: boolean; state: State }>;
export type Found =
	| { how: "packet"; packet: State; via: boolean; all: State }
	/** No packet works: the site needs a folder of its own. */
	| { how: "folder"; all: State }
	/** A refused visit cost the sign-in: it has to be done again, keeping everything. */
	| { how: "lost" };

/**
 * Finds the smallest packet that opens the site signed in. Parts are added one at a time, without the sign-in services
 * of other sites first; then what turns out not to be needed is taken away. Every visit may renew what the site gave,
 * so the next one always starts from what the last one that worked left.
 */
export async function smallest(site: Site, full: State, probe: Probe): Promise<Found> {
	const first = await probe(full);
	if (!first.ok) return { how: "folder", all: full };
	let base = merge(full, first.state, full);
	const tried = new Set<string>();
	let lost = false;
	const attempt = async (parts: readonly Part[], via: boolean) => {
		const sent = keep(site, base, parts, via);
		const id = shape(sent);
		if (lost || !partsOf(sent).length || tried.has(id)) return null;
		tried.add(id);
		const got = await probe(sent);
		if (got.ok) {
			base = merge(sent, got.state, base);
			return keep(site, got.state, parts, via);
		}
		// Where a sign-in is renewed at each visit, a refused one may have ended it.
		const again = await probe(base);
		if (again.ok) base = merge(base, again.state, base);
		else lost = true;
		return null;
	};
	const other = base.cookies.some(c => !own(site, c)) || Object.keys(base.stores).some(o => !ours(site, new URL(o).hostname));
	for (const via of other ? [false, true] : [false]) {
		for (let n = 1; n <= PARTS.length; n++) {
			let parts: Part[] = PARTS.slice(0, n);
			let packet = await attempt(parts, via);
			if (lost) return { how: "lost" };
			if (!packet) continue;
			// With a sign-in service on the way the site's own parts stay: without them the packet would be only the service's.
			for (const p of via ? [] : parts.slice(0, -1)) {
				const less = parts.filter(q => q !== p);
				const smaller = await attempt(less, via);
				if (lost) return { how: "lost" };
				if (smaller) (parts = less), (packet = smaller);
			}
			return { how: "packet", packet, via, all: base };
		}
	}
	return { how: "packet", packet: base, via: other, all: base };
}

/** The values of a packet that nobody but the browser may read. */
export function secrets(state: State, into = new Set<string>()) {
	const add = (value: string, least: number) => {
		if (value.length < least) return;
		for (const form of [value, encodeURIComponent(value), safe(value)]) if (form.length >= least) into.add(form);
	};
	// In storage a site keeps much that the page shows and the agent needs, so only what looks like a credential is hidden.
	const walk = (v: unknown, name: string) => {
		if (typeof v === "string") {
			if (/^\s*[[{]/.test(v)) {
				try {
					return walk(JSON.parse(v), name);
				} catch {}
			}
			const credential = /token|session|auth|secret|jwt|refresh|access|password|credential/i.test(name);
			if (!/\s/.test(v)) add(v, credential ? 8 : 16);
		} else if (v && typeof v === "object") {
			const key = (v as any).$ === "key";
			for (const [k, x] of Object.entries(v)) walk(x, key && /^(d|k|p|q|dp|dq|qi)$/.test(k) ? "secret" : Array.isArray(v) ? name : `${name}.${k}`);
		}
	};
	for (const c of state.cookies) add(c.value, 8), walk(c.value, c.name);
	for (const s of Object.values(state.stores)) {
		for (const [k, v] of s.local) walk(v, k);
		for (const db of s.idb) for (const store of db.stores) for (const [k, v] of store.rows) walk(v, `${store.name}.${k}`);
	}
	return into;
}
const safe = (v: string) => {
	try {
		return decodeURIComponent(v);
	} catch {
		return v;
	}
};
/** Longest first, so that a value inside another does not leave a piece of the longer one. */
export const hide = (text: string, hidden: Set<string>) => [...hidden].sort((a, b) => b.length - a.length).reduce((t, s) => t.replaceAll(s, "[hidden]"), text);
