// The cards filed without asking, as each person is told of them (docs/servers/code.md, "What a run finds"): kept a week to be drawn as ticket
// cards in the chat, and pushed as they come, or once a day for a person who asked for that.

export const FILED_KEPT_MS = 7 * 24 * 3600_000;
const FILED_MAX = 50;
const DIGEST_MS = 24 * 3600_000;

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./store.mjs").createStore>} deps.store
 * @param {ReturnType<typeof import("../../render/chat-strings.mjs").chatStrings>["code"]} deps.strings
 * @param {(text: string) => void} deps.notify - the push.
 * @param {string} [deps.owner]
 */
export function createFiled({ store, strings, notify, owner, now = Date.now }) {
  const emailOf = (person) => (person ?? owner ?? "").toLowerCase();
  const pref = (state, email) => ((state.prefs ??= {})[email] ??= {});
  const mine = (email) => (store.state.filed ?? []).filter((card) => card.person === emailOf(email) && now() - card.at < FILED_KEPT_MS);

  return {
    /** A card was filed beside `source` without the person being asked. */
    add({ person, identifier, title, url, source }) {
      const email = emailOf(person);
      const line = strings.findings.notice(identifier, title, source);
      const daily = store.update((state) => {
        state.filed = [...(state.filed ?? []).filter((card) => now() - card.at < FILED_KEPT_MS), { person: email, id: identifier, title, url, at: now() }].slice(-FILED_MAX);
        const own = state.prefs?.[email];
        if (own?.digest) (own.pending ??= []).push(line);
        return own?.digest === true;
      });
      if (!daily) notify(line);
    },

    /** `{ filed, digest }`: what the person has not put away, newest first. */
    of(email) {
      return { filed: mine(email).filter((card) => !card.gone).reverse().map(({ id, title, url }) => ({ id, title, url })), digest: store.state.prefs?.[emailOf(email)]?.digest === true };
    },

    dismiss(email, id) {
      store.update((state) => {
        for (const card of state.filed ?? []) if (card.person === emailOf(email) && card.id === id) card.gone = true;
      });
    },

    /** Once a day, or each as it comes. What waits for a digest is sent when the person stops wanting one. */
    digest(email, on) {
      const waiting = store.update((state) => {
        const own = pref(state, emailOf(email));
        own.digest = on === true;
        if (own.digest) own.sentAt ??= now();
        const left = own.digest ? [] : (own.pending ?? []);
        if (!own.digest) delete own.pending;
        return left;
      });
      if (waiting.length) notify(waiting.join("\n"));
    },

    /** The tick: the digests whose day is over. */
    send() {
      const due = Object.entries(store.state.prefs ?? {}).filter(([, own]) => own.pending?.length && now() - (own.sentAt ?? 0) >= DIGEST_MS);
      for (const [email] of due) {
        const lines = store.update((state) => {
          const own = state.prefs[email];
          const left = own.pending;
          own.pending = [];
          own.sentAt = now();
          return left;
        });
        notify(lines.join("\n"));
      }
    },
  };
}
