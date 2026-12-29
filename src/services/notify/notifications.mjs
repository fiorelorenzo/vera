// Every notification of the product, in one place: a title that names what it is about and a text with one fact, both short enough
// for a lock screen. Each builder takes facts and answers `{ from, text }`, the two words of a push (`from` is the title the service
// worker shows), through `notification`, which holds the limits; the sender applies the same ones to whatever else it is handed
// (`librechat-say.mjs`). The words are the phrasebook's (`notify` in `render/chat-strings.mjs`), in Italian and English.
import { chatStrings, clipReadable, plainPreview } from "../../render/chat-strings.mjs";

export const TITLE_MAX = 40;
export const TEXT_MAX = 90;

/** `value` on one line of at most `max` characters, cut at a word with an ellipsis. */
export function clipLine(value, max) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length <= max ? text : `${clipReadable(text, max - 1).replace(/[\s,;:.]+$/, "")}…`;
}

export const notification = (title, text) => ({ from: clipLine(title, TITLE_MAX), text: clipLine(text, TEXT_MAX) });

/** Words a person or a model wrote, as one line: no markdown, no address. */
export const factOf = (value) =>
  plainPreview(value, 1000)
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "")
    .replace(/\s*(?:->|→)\s*$/gm, "")
    .replace(/\s+/g, " ")
    .trim();

/** `value` as a sentence: a capital first, a full stop when it ends in none. */
const sentence = (value) => {
  const text = factOf(value);
  if (!text) return "";
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.?!…"]$/.test(text) ? "" : "."}`;
};

/** A title of a name and fixed words: the name is cut so the words stay whole. */
const titled = (format, name) => format(clipLine(name, TITLE_MAX - format("").length));

const PRICE_CURRENCY = { $: "USD", "€": "EUR", "£": "GBP", USD: "USD", EUR: "EUR", GBP: "GBP" };

/** An amount as the language writes it, with the currency the page showed it in. */
function money(locale, amount, currency) {
  const code = PRICE_CURRENCY[String(currency ?? "").toUpperCase()];
  const digits = Number.isInteger(amount) ? 0 : 2;
  return new Intl.NumberFormat(locale, { ...(code ? { style: "currency", currency: code } : {}), minimumFractionDigits: digits, maximumFractionDigits: 2 }).format(amount);
}

/** When a window starts again: the weekday and the hour within a week, else the date. */
function resetWords(s, locale, resetsAt, now, timeZone) {
  const at = new Date(resetsAt);
  if (!Number.isFinite(at.getTime())) return "";
  const zone = timeZone ? { timeZone } : {};
  if (at.getTime() - now >= 7 * 24 * 3600_000) return s.usage.date(new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", ...zone }).format(at));
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...zone }).formatToParts(at).map((part) => [part.type, part.value]));
  return s.usage.weekday(new Intl.DateTimeFormat(locale, { weekday: "long", ...zone }).format(at), Number(parts.hour), parts.minute);
}

/**
 * The builders in `locale`, one per kind of notification.
 * @param {string} [locale]
 */
export function notificationsIn(locale) {
  const s = chatStrings(locale).notify;
  const chat = (title) => String(title ?? "").trim() || s.untitled;
  const subject = (title, temporary) => (temporary ? s.temporary : chat(title));
  return {
    /** A reply ended while the person was not looking. A temporary chat puts neither its title nor its words on a lock screen. */
    reply: ({ title, line, failed = false, temporary = false }) =>
      notification(subject(title, temporary), failed ? s.reply.interrupted : (!temporary && line) || s.reply.ready),

    /** A chat paused on an approval: `what` is what is approved, in a few words. */
    approval: ({ title, what, temporary = false }) =>
      notification(subject(title, temporary), !temporary && factOf(what) ? s.approval.of(factOf(what).replace(/[.?!\s]+$/, "")) : s.approval.bare),

    /** A chat paused on a question of the voice. */
    chatQuestion: ({ title, question, temporary = false }) => notification(subject(title, temporary), (!temporary && factOf(question)) || s.waitingQuestion),

    /** A browser action held for the person's yes: `tool` is what it does, `label` the element it acts on. */
    confirm: ({ host, tool, label }) => {
      const named = label && s.confirm.named[tool]?.(clipLine(label, TEXT_MAX - s.confirm.named[tool]("").length));
      const action = named || (Object.hasOwn(s.confirm.actions, tool) ? s.confirm.actions[tool] : s.confirm.actions.other);
      return notification(host ? titled(s.confirm.title, host) : s.confirm.browser, action);
    },

    /** A screen handed to the person: `label` is the browser, `reason` why. */
    screen: ({ label, reason }) => {
      const said = sentence(reason);
      /* A reason at the limit is said whole, without the full stop that would cut its last word. */
      return notification(titled(s.screen.title, label), (said.length > TEXT_MAX ? factOf(reason) : said) || s.screen.waiting);
    },

    /** A screen closed unanswered while something still waits for it. */
    screenBlocked: ({ label, reason }) => notification(titled(s.screen.closed, label), factOf(reason) ? s.screen.blocked(factOf(reason).replace(/[.\s]+$/, "")) : s.screen.blockedBare),

    password: ({ host, persona }) => notification(titled(s.password.title, host), s.password.text(persona)),

    /** A question of a connected machine. */
    machineQuestion: ({ machine, question }) => notification(titled(s.machine.asks, machine), factOf(question) || s.waitingQuestion),

    /** A connected machine's use of a key that asks first. */
    machineKey: ({ machine, secret, minutes }) => notification(titled(s.machine.key, machine), s.machine.lease(secret, Math.max(1, Math.round(minutes)))),

    /** A project or a chat shared with the person by name: the title is its name, the words say who. */
    shared: ({ by, name }) => notification(name, s.shared(clipLine(by, TEXT_MAX - s.shared("").length))),

    /** What a connected machine tells: it finished, or it has a problem. */
    machineNews: ({ machine, problem = false, title }) => notification(titled(problem ? s.machine.problem : s.machine.done, machine), sentence(title)),

    /** A question that belongs to no chat and no other kind. */
    question: ({ question }) => notification(s.question, factOf(question) || s.waitingQuestion),

    /**
     * A question of Vera Code. `about` (the gate's `form.about`: `kind`, `title` of the work, `facts`) says what is asked in a few words;
     * without one the question itself is the text.
     */
    codeQuestion: ({ about, question }) => {
      const asked = about && s.code.kinds[about.kind];
      if (!asked) return notification(about ? about.title : s.code.title, factOf(question) || s.waitingQuestion);
      const passed = about.facts?.find((fact) => fact.type === "checks" && fact.failed === 0);
      const name = factOf(about.title).replace(/[.\s]+$/, "");
      return notification(asked, passed ? s.code.checked(clipLine(name, TEXT_MAX - s.code.checked("").length)) : sentence(name));
    },

    /** A scheduled chat's result: its first line, or that it is a card; `unread` when the answer could not be read. */
    scheduleResult: ({ name, line, unread = false }) => notification(chat(name), line || (unread ? s.schedule.inChat : s.schedule.card)),
    scheduleFailed: ({ name, reason }) => notification(titled(s.schedule.failed, name), sentence(reason) || s.schedule.reasonInChat),
    scheduleApproval: ({ name }) => notification(chat(name), s.schedule.approval),
    scheduleStopped: ({ name, reason }) => notification(titled(s.schedule.stopped, name), sentence(reason) || s.schedule.noResult),
    scheduleOff: ({ name, reason }) => notification(titled(s.schedule.off, name), sentence(reason) || s.schedule.offBare),

    /** Artifacts published for the person: one is named, several are counted and listed. */
    artifacts: (items) => {
      if (items.length === 1) {
        const [{ title, questions = 0, machine }] = items;
        const look = s.artifact.look(questions);
        return notification(title, machine ? s.artifact.from(machine, look) : look);
      }
      return notification(s.artifact.many(items.length), items.map((item) => item.title).join(", "));
    },

    watchPrice: ({ title, price, limit, currency }) => {
      const asked = money(locale, limit, currency);
      return notification(titled((name) => s.watch.at(name, money(locale, price, currency)), title), s.watch.under(asked));
    },
    watchChanged: ({ title }) => notification(title, s.watch.changed),
    watchContains: ({ title, value }) => notification(title, s.watch.contains(clipLine(value, TEXT_MAX - s.watch.contains("").length))),
    watchStopped: ({ title }) => notification(title, s.watch.stopped),

    /** An account's window is nearly used up; `who` is named to an administrator watching somebody else's. */
    usage: ({ name, percent, window, resetsAt, who, now = Date.now(), timeZone }) => {
      const limit = s.usage.windows[window] ?? s.usage.windows.other;
      const when = resetsAt ? resetWords(s, locale ?? "en", resetsAt, now, timeZone) : "";
      return notification(titled((given) => s.usage.title(given, percent), name ?? s.usage.spend), s.usage.text(limit, when, who));
    },

    signIn: ({ service }) => notification(titled(s.signIn.title, service), s.signIn.text),

    /**
     * A matter that cannot wait: its title, when it is due and the start of what was found (`detail`). With `title` null its words stay
     * off the lock screen: when it is due, the voice it is of (`label`) and the kind of thing it comes from (`source`).
     */
    urgent: ({ title, detail, label, source, deadline, timeZone, locale: at = locale ?? "en" }) => {
      const zone = timeZone ? { timeZone } : {};
      const day = new Intl.DateTimeFormat(at, { day: "numeric", month: "long", ...zone }).format(deadline);
      const time = new Intl.DateTimeFormat(at, { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...zone }).format(deadline);
      if (title === null) {
        const from = Object.hasOwn(s.urgent.from, source) ? s.urgent.from[source] : null;
        return notification(label ? titled(s.urgent.of, label) : s.urgent.hidden, s.urgent.due(day, time, from));
      }
      return notification(title, [s.urgent.due(day, time), sentence(detail)].filter(Boolean).join(" "));
    },

    /** A connected service refuses because the person's sign-in to it ended. */
    signedOut: ({ name }) => notification(titled(s.signedOut.title, name), s.signedOut.text),

    /** An app outside Vera: it can now get in (`connected`), still tries once closed (`trying`), or calls far more than usual (`unusual`). A program key: it ends soon (`ending`). A connected machine's key: it ends soon unless used (`machine`). */
    outside: ({ kind, app }) => notification(titled(s.outside[kind].title, app), s.outside[kind].text),

    /** How each thing the installation checks is called, and what does not work without it (`part.<kind>(name)`). */
    part: {
      service: (id) => {
        const [name, effect] = s.health.parts[id] ?? [id, s.health.why];
        return { name, effect };
      },
      address: (product) => ({ name: s.health.address(product), effect: s.health.addressEffect }),
      docker: (product) => ({ name: s.health.docker(product), effect: s.health.dockerEffect }),
      connector: (name) => ({ name, effect: s.health.connectorEffect, connected: true }),
      tracker: (name) => ({ name, effect: s.health.trackerEffect, connected: true }),
      runner: (name) => ({ name, effect: s.health.runnerEffect, connected: true }),
    },

    /** What stopped working: one part with what it takes with it, several by name. */
    health: ({ parts }) =>
      parts.length === 1
        ? notification(titled(parts[0].connected ? s.health.disconnected : s.health.down, parts[0].name), parts[0].effect)
        : notification(s.health.many(parts.length), parts.map((part) => part.name).join(", ")),

    /** A person's own key refused while working on their memories (`reason`: `auth` or `no_credit`). */
    ownKey: ({ reason, provider }) => notification(titled(s.ownKey[reason].title, provider), s.ownKey[reason].text),

    /** The weekly questions about memories that contradict each other. */
    memory: ({ open }) => notification(s.memory.title(open), s.memory.text),

    /** What Vera Code tells of a delivery that needs no answer: `kind` names it, `subject` the work. */
    codeNotice: ({ kind, subject }) => notification(s.code.notices[kind], factOf(subject)),
    /** A plan's questions, titled by the plan: one is said, several are counted. */
    planQuestion: ({ about, count = 1 }) => notification(about.card, count > 1 ? s.plan.questions(count) : factOf(about.title)),

    /** The cards Vera Code filed, for a person who asked to be told once a day. */
    filedDigest: ({ titles }) => notification(s.code.filed(titles.length), titles.map(factOf).join(", ")),
  };
}
