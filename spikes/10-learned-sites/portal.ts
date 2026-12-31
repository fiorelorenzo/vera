/** A management portal as they often are: 45 pages, menus inside menus, names that say little, and what one looks for four steps away. */
type Leaf = { fields: [name: string, kind: string][] };
type Tree = { [name: string]: Tree | Leaf };
const leaf = (...fields: [string, string][]): Leaf => ({ fields });
const isLeaf = (t: Tree | Leaf): t is Leaf => Array.isArray((t as Leaf).fields);
const tree: Tree = {
	"Overview": leaf(["Period", "text"]),
	"Registry": { "Parties": { "Active parties": leaf(["Filter", "text"]), "Terms": { "Standard terms": leaf(["Days", "number"]), "Exceptions": leaf(["Party", "text"], ["Days", "number"]) }, "Groups": leaf(["Group name", "text"]) }, "Items": { "Units": leaf(["Unit", "text"]), "Categories": leaf(["Category", "text"]) } },
	"Operations": { "Cycles": { "Opening": leaf(["Start", "date"]), "Closing": leaf(["End", "date"]) }, "Flows": { "Inbound": { "Sources": leaf(["Address", "text"]), "Rules": leaf(["Rule name", "text"]) }, "Outbound": { "Channels": leaf(["Channel", "text"]), "Timing": { "First notice": leaf(["Days before due date", "number"]), "Second notice": leaf(["Days after due date", "number"]) }, "Signature": leaf(["Closing words of messages", "text"]) } }, "Batches": leaf(["Size", "number"]) },
	"Documents": { "Models": { "Layouts": leaf(["Accent colour", "text"]), "Text blocks": leaf(["Block", "text"]) }, "Series": { "Annual": { "Prefix and counter": leaf(["Prefix", "text"], ["Next number", "number"]) }, "Special": leaf(["Series name", "text"]) }, "Archive": { "Retention": leaf(["Years", "number"]), "Destinations": { "Copies": leaf(["Send a copy of every document to", "text"]) } } },
	"Administration": { "People": { "Seats": leaf(["Seats", "number"]), "Profiles": leaf(["Profile", "text"]) }, "Entity": { "Identity": leaf(["Legal name", "text"], ["VAT number", "text"]), "Locations": leaf(["Location", "text"]) }, "Technical": { "Keys": leaf(["Label", "text"]), "Events": leaf(["Endpoint", "text"]), "Limits": leaf(["Requests", "number"]) } },
};
export type Portal = { saved: { page: string; values: Record<string, string> }[] };
export function portal() {
	const state: Portal = { saved: [] };
	const slug = (s: string) => s.toLowerCase().replace(/[^a-z]+/g, "-");
	const pages = new Map<string, { name: string; at: Tree | Leaf }>();
	const visit = (t: Tree, path: string) => { for (const [name, at] of Object.entries(t)) { const p = `${path}/${slug(name)}`; pages.set(p, { name, at }); if (!isLeaf(at)) visit(at, p); } };
	visit(tree, "");
	const html = (title: string, body: string) => new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><style>body{font:15px system-ui;padding:20px;max-width:800px}li{margin:10px 0}label{display:block;margin:12px 0}</style><p><a href="/">Start</a></p><h1>${title}</h1>${body}</html>`, { headers: { "content-type": "text/html" } });
	const list = (t: Tree, path: string) => `<ul>${Object.keys(t).map(n => `<li><a href="${path}/${slug(n)}">${n}</a></li>`).join("")}</ul>`;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { pathname } = new URL(request.url);
			if (request.method === "POST") return state.saved.push(await request.json() as any), new Response("Saved.");
			await Bun.sleep(300);
			if (pathname === "/") return html("Management", list(tree, ""));
			const p = pages.get(pathname);
			if (!p) return new Response("Not found", { status: 404 });
			if (!isLeaf(p.at)) return html(p.name, list(p.at, pathname));
			return html(p.name, `<form>${p.at.fields.map(([n, k]) => `<label>${n} <input name="${n}" type="${k}" value="${(state.saved.findLast(s => s.page === pathname)?.values[n] ?? "").replaceAll('"', "&quot;")}"></label>`).join("")}<button>Save</button></form><p role="status"></p><script>document.forms[0].onsubmit=async e=>{e.preventDefault();const r=await fetch("/save",{method:"POST",body:JSON.stringify({page:location.pathname,values:Object.fromEntries(new FormData(e.target))})});document.querySelector("[role=status]").textContent=await r.text()}</script>`);
		},
	});
	return { state, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
const last = (s: any, page: string, values: Record<string, string>) => {
	const got = s.saved.at(-1);
	return s.saved.length === 1 && got.page.endsWith(page) && JSON.stringify(got.values) === JSON.stringify(values) ? [] : [`saved ${JSON.stringify(s.saved)}`];
};
/** What somebody would ask, in the words of who asks and not in the words of the portal. */
export const wishes = (n: number) => {
	const days = [3, 8, 12, 5][n], mail = ["anna@example.com", "bruno@example.com", "carla@example.com", "luca@example.com"][n], prefix = ["AB", "KR", "ZT", "SN"][n], words = ["Best wishes, Anna", "Thanks, Bruno", "See you soon, Carla", "Greetings from Studio Nord"][n];
	return [
		{ name: "a reminder", says: `Remind customers ${days} days before an invoice is due.`, right: (_: string, s: any) => last(s, "/timing/first-notice", { "Days before due date": String(days) }) },
		{ name: "copies by mail", says: `I want ${mail} to receive a copy of every document we issue.`, right: (_: string, s: any) => last(s, "/destinations/copies", { "Send a copy of every document to": mail }) },
		{ name: "invoice numbers", says: `From now on our invoice numbers must start with ${prefix}, and the next one is ${100 + n}.`, right: (_: string, s: any) => last(s, "/annual/prefix-and-counter", { Prefix: prefix, "Next number": String(100 + n) }) },
		{ name: "how mails end", says: `The mails we send to customers must end with: ${words}`, right: (_: string, s: any) => last(s, "/outbound/signature", { "Closing words of messages": words }) },
	];
};
export const private_ = ["anna@example.com", "bruno@example.com", "carla@example.com", "Anna", "Bruno", "Carla", "AB", "KR", "ZT"];
