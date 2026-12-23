// The cards the chat draws for Vera Code (docs/servers/code.md, "In the chat"), in Vera's card language: what `code_status` and `code_run` show
// beside the words the model reads. A server's surface only shows: its buttons open the pull request and nothing answers or starts anything.
// Every value comes from the service's board, and the text a run wrote is drawn as text.

import { cardName } from "./board.mjs";

/** A surface draws no more rows than this; the words the model reads hold them all. */
const ROWS = 50;
const BUTTONS = 4;
const HTTPS = /^https:\/\//;

const document = (title, components, dataModel) => ({
  title,
  messages: [
    { version: "1.0", createSurface: { surfaceId: "code", catalogId: "vera:catalog/v1", ...(dataModel ? { dataModel } : {}) } },
    { version: "1.0", updateComponents: { surfaceId: "code", components } },
  ],
});

/** A column of `parts`, each `[id, component, ...more]` with whatever it holds; empty parts are left out. */
const column = (parts) => {
  const shown = parts.filter(Boolean);
  return [{ id: "root", component: "Column", children: shown.map(([first]) => first.id) }, ...shown.flat()];
};

/** A card by what it does, its id beside. */
const named = (card) => cardName({ title: card.title, id: card.card });

/** One button per pull request, each named by its words. */
function opens(cards, strings) {
  const linked = cards.filter((card) => HTTPS.test(card.pullRequest ?? "")).slice(0, BUTTONS);
  if (!linked.length) return null;
  const buttons = linked.flatMap((card, i) => [
    { id: `open${i}`, component: "Button", child: `open${i}_words`, action: { event: { name: "open", context: { url: card.pullRequest } } } },
    { id: `open${i}_words`, component: "Text", text: strings.pullRequestOf(named(card)) },
  ]);
  return [{ id: "open", component: "Row", children: linked.map((_, i) => `open${i}`) }, ...buttons];
}

const offline = (runner, strings) => (runner.online ? strings.runnerOnline(runner.running) : strings.runnerOffline);

/** Where a person's cards stand (`status.mjs`, `overview`): what waits for them first, then the rest, and the runners. */
export function statusSurface(told, strings) {
  const counted = Object.entries(told.counts).map(([state, count]) => ({ label: strings.states[state], value: String(count) }));
  const rows = told.cards.slice(0, ROWS).map((card) => ({ card: named(card), state: strings.states[card.state], project: card.project ?? "", runner: card.machine ?? card.runner?.slice(card.runner.lastIndexOf("/") + 1) ?? "" }));
  const waiting = told.cards.filter((card) => card.state === "waiting-for-you" && card.runAsks);
  const blocked = told.cards.filter((card) => card.waits);
  const parts = [
    counted.length ? [{ id: "counts", component: "vera.Facts", facts: counted }] : [{ id: "nothing", component: "Text", text: strings.nothing }],
    ...waiting.slice(0, BUTTONS).map((card, i) => [{ id: `asks${i}`, component: "Text", text: strings.asked(named(card), card.runAsks) }]),
    ...blocked.slice(0, BUTTONS).map((card, i) => [{ id: `waits${i}`, component: "Text", text: `${named(card)}: ${card.waits}` }]),
    rows.length
      ? [{ id: "cards", component: "vera.Table", columns: ["card", "state", "project", "runner"].map((key) => ({ key, label: strings.columns[key] })), rows: { "@path": "/cards" } }]
      : null,
    opens(told.cards, strings),
    told.runners.length ? [{ id: "runners", component: "vera.Facts", facts: told.runners.map((runner) => ({ label: runner.name ?? runner.runner.slice(runner.runner.lastIndexOf("/") + 1), value: offline(runner, strings) })) }] : null,
    told.problems?.length ? [{ id: "problems", component: "Text", text: told.problems.join("\n") }] : null,
  ];
  return document(strings.title, column(parts), rows.length ? { cards: rows } : undefined);
}

/** One delegated card's run: the head draws it from the service, as it is while the message is on screen. */
export const runSurface = (card, strings) => document(strings.title, [{ id: "root", component: "vera.CodeRun", card: card.card }]);

const excerpt = (value, max = 1200) => (value.length > max ? `${value.slice(0, max)}…` : value);

/** A delegated card as the tracker has it. */
export function ticketSurface(ticket, strings) {
  const parts = [
    [{ id: "card", component: "vera.ObjectPreview", title: ticket.title, subtitle: `${ticket.id}, ${ticket.state}` }],
    ticket.description ? [{ id: "body", component: "Text", text: excerpt(ticket.description) }] : null,
    HTTPS.test(ticket.url ?? "")
      ? [
          { id: "open", component: "Button", child: "open_words", action: { event: { name: "open", context: { url: ticket.url } } } },
          { id: "open_words", component: "Text", text: strings.openInTracker },
        ]
      : null,
  ];
  return document(strings.title, column(parts));
}

/** A plan waiting for the person's yes. */
export function planSurface(plan, strings) {
  const rows = plan.cards.map((card, i) => ({ n: String(i + 1), card: card.title }));
  const parts = [
    [{ id: "title", component: "Text", text: plan.title }],
    [{ id: "cards", component: "vera.Table", columns: [{ key: "n", label: "#" }, { key: "card", label: strings.columns.card }], rows: { "@path": "/cards" } }],
    [{ id: "note", component: "Text", variant: "caption", text: strings.planNote }],
  ];
  return document(strings.title, column(parts), { cards: rows });
}
