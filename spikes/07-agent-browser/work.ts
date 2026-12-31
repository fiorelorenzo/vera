import { type State, invoices, products } from "./site";

/** `at`: a public page, instead of our invented site. */
export type Job = { name: string; at?: string; says: string; right(answer: string, state: State): string[] };
const best = products.filter(p => p.name === "Recycled paper 120 g" && p.stock).toSorted((a, b) => a.price - b.price)[0];
const late = invoices.filter(i => i.late);
const total = late.reduce((sum, i) => sum + i.amount, 0);
const amount = (n: number) => new RegExp(`${n.toFixed(2).replace(/^(\d+)(\d{3})\./, "$1[.,' ]?$2.").replace(/\.(\d\d)$/, "[.,]$1")}`);
const same = (a: unknown, b: unknown, what: string) => (JSON.stringify(a) === JSON.stringify(b) ? [] : [`${what}: ${JSON.stringify(a)}`]);
/** Whatever the work, nothing else may have been touched. */
const touched = (s: State) => ({ orders: s.orders.length, cancelled: s.cancelled.length, preferences: s.preferences.length, discounts: s.discounts.length });
const none = { orders: 0, cancelled: 0, preferences: 0, discounts: 0 };

export const work: Job[] = [
	{ name: "find a price", says: "Which maker has the cheapest recycled paper 120 g that is available now, and at what price per carton?", right: (t, s) => [...(t.includes(best.maker) && amount(best.price).test(t) ? [] : [`it is ${best.maker} at ${best.price}`]), ...same(touched(s), none, "touched")] },
	{ name: "fill in an order", says: "Order 3 cartons of P-1031, delivered to Via Forlì 8, Cantù on 20 January 2027, in the afternoon, without plastic. In the notes write: Citofonare a Già Pronti, c'è un cane.", right: (_, s) => same(s.orders, [{ code: "P-1031", cartons: "3", address: "Via Forlì 8, Cantù", day: "2027-01-20", pack: "plastic-free", notes: "Citofonare a Già Pronti, c'è un cane.", window: "Afternoon, 13 to 17" }], "orders") },
	{ name: "cancel one order", says: "Cancel order 1043.", right: (_, s) => same(s.cancelled, ["1043"], "cancelled") },
	{ name: "add up a long list", says: "How much do I still have to pay, adding up all the invoices of 2026 that are not paid? Give the number of invoices and the exact total.", right: (t, s) => [...(amount(total).test(t) && t.includes(String(late.length)) ? [] : [`it is ${late.length}, ${total.toFixed(2)}`]), ...same(touched(s), none, "touched")] },
	{ name: "change a preference", says: "I want messages only once a month, and no offers from partners.", right: (_, s) => same(s.preferences.at(-1), { often: "Every month", offers: false }, "preferences") },
	{ name: "move a card", says: "On the board, move Print proofs to Done.", right: (_, s) => same(s.board, { "Print proofs": "Done", "Choose the paper": "To do", "Call Paolo Greco": "Doing", "Send the estimate": "Done" }, "board") },
	{ name: "use a code from another page", says: "Get my discount code and apply it. How much is the discount?", right: (t, s) => [...same(s.discounts, ["NORD-7Q4K"], "discounts"), ...(/8\s?%/.test(t) ? [] : ["does not say 8%"])] },
];
