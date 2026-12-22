// The cards filed without asking, as each person is told of them (docs/servers/code.md, "What a run finds"): kept a week to be drawn as ticket
// cards in the chat, and pushed as they come, or once a day for a person who asked for that.

export const FILED_KEPT_MS = 7 * 24 * 3600_000;
const FILED_MAX = 50;
/** A digest goes at this hour of the person's own day. */
const DIGEST_HOUR = 18;

/** The day whose digest `at` belongs to, in `zone`: what arrives after the hour waits for the next one. */
const slot = (at, zone) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at - DIGEST_HOUR * 3600_000);

const isZone = (zone) => {
  try {
    return typeof zone === "string" && Boolean(new Intl.DateTimeFormat("en", { timeZone: zone }));
  } catch {
    return false;
  }
};

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./store.mjs").createStore>} deps.store
 * @param {ReturnType<typeof import("../../render/chat-strings.mjs").chatStrings>["code"]} deps.strings
 * @param {(text: string, email: string) => void} deps.notify - the push, to that person's devices.
 * @param {string} [deps.owner]
 * @param {string} [deps.zone] - the zone of a person whose own is not known.
 */
export function createFiled({ store, strings, notify, owner, zone = "UTC", now = Date.now }) {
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
        if (own?.digest) {
          if (!own.pending?.length) own.since = now();
          (own.pending ??= []).push(line);
        }
        return own?.digest === true;
      });
      if (!daily) notify(line, email);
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
    digest(email, on, timeZone) {
      const waiting = store.update((state) => {
        const own = pref(state, emailOf(email));
        own.digest = on === true;
        if (isZone(timeZone)) own.zone = timeZone;
        const left = own.digest ? [] : (own.pending ?? []);
        if (!own.digest) delete own.pending;
        return left;
      });
      if (waiting.length) notify(waiting.join("\n"), emailOf(email));
    },

    /** The tick: the digests whose hour has come. */
    send() {
      const due = Object.entries(store.state.prefs ?? {}).filter(([, own]) => own.pending?.length && slot(now(), own.zone ?? zone) !== slot(own.since, own.zone ?? zone));
      for (const [email] of due) {
        const lines = store.update((state) => {
          const own = state.prefs[email];
          const left = own.pending;
          own.pending = [];
          return left;
        });
        notify(lines.join("\n"), email);
      }
    },
  };
}
