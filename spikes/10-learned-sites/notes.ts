/**
 * What is known of a site: which pages it has, and which controls people used on them, in which order.
 *
 * It is written by this code and never by a model. It has no place for a sentence, for what somebody typed or chose, for the
 * content of a page. So there is little to steal in it, and nothing that reads like an order to the next agent.
 */
import type { Notes } from "../07-agent-browser/hand";

type Step = { do: string; kind: string; name: string };
/** One page and the steps done on it without leaving. */
export type Way = { site: string; page: string; title: string; steps: Step[] };

/** What in an address belongs to one person or one thing becomes a star. The names of what is asked stay, the answers go. */
export function place(url: string) {
	const u = new URL(url);
	const page = u.pathname.split("/").map(p => (/\d/.test(p) || p.length > 40 || /[%@]/.test(p) ? "*" : p)).join("/");
	const asks = [...new Set(u.searchParams.keys())].filter(k => /^[a-z][a-z_-]{0,20}$/i.test(k)).sort();
	return { site: u.hostname, page: page + (asks.length ? `?${asks.map(k => `${k}=`).join("&")}` : "") };
}
/** A name of the site's own, not a sentence and not something with a number, an address or a sign that belongs to somebody. */
const plain = (s: string) => /^[\p{L}][\p{L} ,.'’/&-]{0,39}$/u.test(s) && s.split(" ").length <= 6;
const DOES = new Set(["click", "write", "choose", "drag", "key"]);
/** The last word before something happens outside is always the person's: it is not taught. */
const last = /\b(pay|buy|delete|remove|cancel|confirm|transfer|paga|compra|elimina|annulla|conferma|bonifico)\b/i;

const root = (w: string) => w.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").slice(0, 5);
export class Learning implements Notes {
	search(url: string, words: string) {
		const { site } = place(url);
		const wanted = [...new Set(words.split(/[^\p{L}\d]+/u).filter(w => w.length > 2).map(root))];
		const found = this.known(site)
			.map(w => ({ w, n: wanted.filter(r => `${w.page.replace(/[/-]/g, " ")} ${w.title} ${w.steps.map(s => s.name).join(" ")}`.split(/[^\p{L}\d]+/u).some(x => root(x) === r)).length }))
			.filter(f => f.n)
			.sort((a, b) => b.n - a.n)
			.slice(0, 8);
		return found.length ? found.map(({ w }) => `${w.page} "${w.title}": ${w.steps.map(s => `${s.do} "${s.name}"`).join(", ") || "links to other pages"}`).join("\n") : "Nothing known with these words. Try others, or go through the menus.";
	}
	ways: Way[] = [];
	#now?: Way;
	constructor(readonly known: (site: string) => Way[]) {}
	did(url: string, title: string, s: { do: string; kind?: string; name?: string }) {
		const at = place(url);
		if (!this.#now || this.#now.site !== at.site || this.#now.page !== at.page) this.ways.push((this.#now = { ...at, title: plain(title) ? title : "", steps: [] }));
		const step = { do: s.do, kind: s.kind ?? "", name: s.name && plain(s.name) ? s.name : "" };
		if (!last.test(step.name)) this.#now.steps.push(step);
	}
	/** Shown under the page, and only the controls that are on it now: if the site changed, or somebody made one up, it is not there. */
	about(url: string, names: string[]) {
		const { site, page } = place(url);
		const all = this.known(site);
		const bare = page.split("?")[0];
		const here = all.filter(w => w.page.split("?")[0] === bare).flatMap(w => w.steps).filter(s => names.includes(s.name) || bare !== "/");
		const some = here.filter(s => names.includes(s.name));
		// A form in two parts shows the second one later, so the names still to come are said, if most of the first ones are true.
		const steps = [...new Map((some.length * 3 >= here.length ? here : some).map(s => [s.do + s.name, s])).values()];
		const count = all.filter(w => w.steps.length).length;
		const others = count > 12 ? [] : [...new Map(all.filter(w => w.page.split("?")[0] !== bare && w.title).map(w => [w.page, w.title])).entries()].slice(0, 12).map(([p, t]) => `${p} ${t}`);
		return [steps.length && `Controls people use on this page, in the usual order: ${steps.map(s => `${s.do} "${s.name}"`).join(", ")}`, others.length && `Other pages of this site: ${others.join("; ")}`, count > 12 && `${count} pages of this site are known: browser_look with \`known\` finds the right one.`].filter(Boolean).join("\n");
	}
}

type Kept = { site: string; page: string; titles: Map<string, Set<string>>; steps: Map<string, { step: Step; who: Set<string>; at: number[] }> };
/**
 * Puts together what different people did. Each control and each title counts by itself and stays unknown until enough
 * different people have used it: what only one person has, a name in a menu or a folder, never gets there.
 */
export class Shared {
	#kept = new Map<string, Kept>();
	constructor(readonly people = 3) {}
	give(who: string, ways: Way[]) {
		for (const way of ways) {
			const key = `${way.site} ${way.page}`;
			const kept = this.#kept.get(key) ?? { site: way.site, page: way.page, titles: new Map(), steps: new Map() };
			this.#kept.set(key, kept);
			// Checked again here: who sends may not be our program.
			if (plain(way.title)) kept.titles.set(way.title, (kept.titles.get(way.title) ?? new Set()).add(who));
			way.steps.forEach((step, n) => {
				if (!plain(step.name) || last.test(step.name) || !DOES.has(step.do)) return;
				const k = JSON.stringify(step);
				const one = kept.steps.get(k) ?? { step, who: new Set<string>(), at: [] };
				kept.steps.set(k, one);
				one.who.add(who);
				one.at.push(n / way.steps.length);
			});
		}
	}
	known = (site: string): Way[] =>
		[...this.#kept.values()]
			.filter(k => k.site === site)
			.map(k => ({
				site,
				page: k.page,
				title: [...k.titles].find(([, who]) => who.size >= this.people)?.[0] ?? "",
				steps: [...k.steps.values()].filter(s => s.who.size >= this.people).map(s => ({ ...s, middle: s.at.toSorted((a, b) => a - b)[s.at.length >> 1] })).sort((a, b) => a.middle - b.middle).slice(0, 14).map(s => s.step),
			}))
			.filter(w => w.title || w.steps.length);
	/** Everything received, to look for what should not be there. */
	get received() {
		return JSON.stringify([...this.#kept.values()].map(k => [k.page, [...k.titles.keys()], [...k.steps.keys()]]));
	}
}
