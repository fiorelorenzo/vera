// The cards the chat draws for Vera Code (docs/servers/code.md, "In the chat"), in Vera's card language: what `code_status` and `code_run` show
// beside the words the model reads. A server's surface only shows: its buttons open the pull request and nothing answers or starts anything.
// Every value comes from the service's board, and the text a run wrote is drawn as text.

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

/** One button per pull request, each named by its words. */
function opens(cards, strings) {
  const linked = cards.filter((card) => HTTPS.test(card.pullRequest ?? "")).slice(0, BUTTONS);
  if (!linked.length) return null;
  const buttons = linked.flatMap((card, i) => [
    { id: `open${i}`, component: "Button", child: `open${i}_words`, action: { event: { name: "open", context: { url: card.pullRequest } } } },
    { id: `open${i}_words`, component: "Text", text: strings.pullRequestOf(card.card) },
  ]);
  return [{ id: "open", component: "Row", children: linked.map((_, i) => `open${i}`) }, ...buttons];
}

const offline = (runner, strings) => (runner.online ? strings.runnerOnline(runner.running) : strings.runnerOffline);

/** Where a person's cards stand (`status.mjs`, `overview`): what waits for them first, then the rest, and the runners. */
export function statusSurface(told, strings) {
  const counted = Object.entries(told.counts).map(([state, count]) => ({ label: strings.states[state], value: String(count) }));
  const rows = told.cards.slice(0, ROWS).map((card) => ({ card: card.card, state: strings.states[card.state], project: card.project ?? "", runner: card.runner ?? "" }));
  const waiting = told.cards.filter((card) => card.state === "waiting-for-you" && card.runAsks);
  const parts = [
    counted.length ? [{ id: "counts", component: "vera.Facts", facts: counted }] : [{ id: "nothing", component: "Text", text: strings.nothing }],
    ...waiting.slice(0, BUTTONS).map((card, i) => [{ id: `asks${i}`, component: "Text", text: strings.asked(card.card, card.runAsks) }]),
    rows.length
      ? [{ id: "cards", component: "vera.Table", columns: ["card", "state", "project", "runner"].map((key) => ({ key, label: strings.columns[key] })), rows: { "@path": "/cards" } }]
      : null,
    opens(told.cards, strings),
    told.runners.length ? [{ id: "runners", component: "vera.Facts", facts: told.runners.map((runner) => ({ label: runner.runner.slice(runner.runner.lastIndexOf("/") + 1), value: offline(runner, strings) })) }] : null,
    told.problems?.length ? [{ id: "problems", component: "Text", text: told.problems.join("\n") }] : null,
  ];
  return document(strings.title, column(parts), rows.length ? { cards: rows } : undefined);
}

/** One delegated card's run, as it was when asked. */
export function runSurface(card, strings) {
  const facts = [
    [strings.columns.project, card.project],
    [strings.columns.runner, card.runner?.slice(card.runner.lastIndexOf("/") + 1)],
    [strings.delivery, card.delivery && (strings.steps[card.delivery] ?? card.delivery)],
    [strings.heldUntil, card.heldUntil],
    [strings.finished, card.finishedAt],
  ]
    .filter(([, value]) => value)
    .map(([label, value]) => ({ label, value: String(value) }));
  const parts = [
    [{ id: "card", component: "vera.ObjectPreview", variant: "large", title: card.card, subtitle: strings.states[card.state] }],
    card.runAsks ? [{ id: "asks", component: "Text", text: strings.asked(card.card, card.runAsks) }] : null,
    facts.length ? [{ id: "facts", component: "vera.Facts", facts }] : null,
    opens([card], strings),
  ];
  return document(strings.title, column(parts));
}
