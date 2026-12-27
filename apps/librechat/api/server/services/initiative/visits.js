/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * The daily visit: once a local day the check reads, through the guard's read mode, the page of each service a voice has no
 * connector of and its browser profile is signed in to. Which service, voice and address is the Settings service's answer
 * (`visits` of `/v1/initiative/sources`); nothing here chooses one.
 *
 * Kept per profile and service: the day it was visited, and hashes of the words of its lines, with dates, times and numbers
 * taken out, so "3 min ago" or one more view is no news. A line of three words or more not seen before is news; the first visit
 * is the baseline. No text of a page is kept or logged.
 *
 * A page that asks to sign in, or a sign-in the detector no longer sees, is one matter asking the person to sign in again. The
 * page is left alone until the sign-in may be back (the detector sees it again or sees a new session, or the person marks the
 * matter done), is then tried once a day at most, and the matter is settled only by a visit that read it.
 */
const { createHash } = require('node:crypto');
const { MORNING_HOUR } = require('./timezone');

/** The most one check of one person spends on visits; what is left is visited at the next. */
const VISITS_BUDGET_MS = 3 * 60 * 1000;
/** The most browser profiles one check wakes. */
const MAX_PROFILES = 2;
/** A page with fewer lines than this did not load. */
const MIN_LINES = 5;
const MAX_LINES = 2000;
/** The kind of the source a sign-in matter rests on. */
const SIGN_IN = 'signin';
/** What marks the ref of a matter that rests on a visited page (`check.js`). */
const PAGE_REF = '#page:';

const UNIT =
  '(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?|mo|months?|y|years?|second[oi]|minut[oi]|or[ae]|giorn[oi]|settiman[ae]|mes[ei]|ann[oi])';
/** What says when, relative to the moment of reading, in words as much as in digits: taken out before the words are. */
const AGO = [
  new RegExp(`\\b(?:in )?(?:\\d+|an?|un[ao']?) ?${UNIT}\\.?(?: (?:ago|fa|left))`, 'g'),
  new RegExp(`\\bin (?:\\d+|an?) ?${UNIT}\\b`, 'g'),
];
/** Words that only say when: months, weekdays, and what is left of a date or a clock time once its digits are gone. */
const WHEN = new Set(
  `january february march april may june july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec
  gennaio febbraio marzo aprile maggio giugno luglio agosto settembre ottobre novembre dicembre gen mag giu lug ago set ott dic
  monday tuesday wednesday thursday friday saturday sunday mon tue tues wed thu thur thurs fri sat sun
  lunedì martedì mercoledì giovedì venerdì sabato domenica lun mer gio ven sab dom
  today yesterday tomorrow now just am pm oggi ieri domani adesso ora`.split(/\s+/),
);
/** A line says something of its own from this many words on: a shorter one is read with the last such line before it. */
const MIN_WORDS = 3;
/** Marks the hash of a line that can be news. */
const SAYS = '+';

/** The words of a line: no date, weekday, clock time, count or percentage, and nothing of a line that is only numbers. */
function wordsOf(text) {
  return AGO.reduce((rest, time) => rest.replace(time, ' '), text.toLowerCase())
    .split(/\s+/)
    .filter((token) => !/\p{N}/u.test(token))
    .flatMap((token) => token.match(/\p{L}+/gu) ?? [])
    .filter((word) => !WHEN.has(word));
}

/**
 * The hashes of what a tree says: each node's words and value, without its uid, its address, any time or number. A short one
 * ("Failed") is hashed with the line before it that says more, so a post that turns from scheduled to failed is another line.
 */
function pageLines(tree) {
  const found = new Set();
  let context = '';
  for (const line of tree.split('\n')) {
    const node = /^\s*uid=\S+ (\S+) "(.*?)"(?: (.*))?$/.exec(line);
    /** A line with no words of a node's own says nothing; one with no uid is the rest of a name that runs over lines. */
    let text = /^\s*uid=|^\[left out:/.test(line) ? '' : line;
    if (node) {
      text = `${node[2]} ${/\bvalue="([^"]*)"/.exec(node[3] ?? '')?.[1] ?? ''}`;
    }
    const words = wordsOf(text);
    if (words.length === 0) {
      continue;
    }
    let said = words.join(' ');
    let news = words.length >= MIN_WORDS;
    if (news) {
      context = said;
    } else if (context) {
      said = `${context} | ${said}`;
      news = true;
    }
    const hash = createHash('sha256').update(said).digest('base64url').slice(0, 16);
    found.add(news ? `${SAYS}${hash}` : hash);
    if (found.size >= MAX_LINES) {
      break;
    }
  }
  return [...found];
}

/** What the read mode answered, as the visit's outcome. `later` is not the day's visit: the next check tries again. */
function pageOutcome({ text, isError }) {
  if (isError) {
    if (text.startsWith('signed_out')) {
      return { outcome: 'signed_out' };
    }
    /** A person has the profile, or there is no memory to start its browser. */
    const later = /^(?:Not read: a person|Not opened: the browser profile could not be started)/;
    return { outcome: later.test(text) ? 'later' : 'failed' };
  }
  const lines = pageLines(text);
  return lines.length < MIN_LINES
    ? { outcome: 'failed' }
    : { outcome: 'read', lines, truncated: /^\[left out:/m.test(text) };
}

/**
 * @param {object} args
 * @param {object} args.person
 * @param {Array<object>} args.visits each voice's `visits`, with the voice's id as `voice`
 * @param {Array<object>} args.before what was kept of them
 * @param {{ day: string, hour: number }} args.local the person's day and hour
 * @param {(visit: object) => Promise<{ outcome: string, lines?: string[] }>} args.visit
 * @param {{ ask: (person: object, visit: object) => Promise<string>, settle: (person: object, matter: string) => Promise<unknown>,
 *   done: (person: object, matter: string) => Promise<boolean> }} args.signIn the matter that asks to sign in again
 * @param {() => number} [args.now]
 * @returns {Promise<{ kept: object[], changed: object[], waiting: object[] }>} `changed`: the visits whose page says something
 * new; `waiting`: those due today that this check left for the next
 */
async function runVisits({ person, visits, before = [], local, visit, signIn, now = Date.now }) {
  const kept = new Map(before.map((entry) => [entry.key, { ...entry }]));
  const changed = [];
  const waiting = [];
  const started = now();
  const woken = new Set();
  const save = (of, more) =>
    kept.set(of.key, {
      ...kept.get(of.key),
      key: of.key,
      server: of.server,
      voice: of.voice,
      name: of.name,
      ...more,
    });
  /** `again`: the person said it was done and the page still asks, so the matter opens again. */
  const askToSignIn = async (of, more, again = false) => {
    const held = again ? null : kept.get(of.key)?.matter;
    const matter = held ?? (await signIn.ask(person, of));
    save(of, { ...more, out: true, matter });
  };
  /** The longest untried first, so neither the limits nor a profile held all day leaves one out for good. */
  const tried = (of) => new Date(kept.get(of.key)?.tried ?? 0).getTime();
  const due = [...visits].sort((a, b) => tried(a) - tried(b));
  for (const of of due) {
    let last = kept.get(of.key);
    if (!of.signedIn) {
      /** Only a sign-in that was used once can be lost. */
      if (last?.at) {
        await askToSignIn(of, { gone: true, outcome: 'signed_out' });
      }
      continue;
    }
    let done = false;
    if (last?.out) {
      done = await signIn.done(person, last.matter);
      if (!(last.gone || last.stamp !== of.stamp || done)) {
        continue;
      }
    }
    if (local.hour < MORNING_HOUR || last?.day === local.day) {
      continue;
    }
    if (
      now() - started >= VISITS_BUDGET_MS ||
      (!woken.has(of.profile) && woken.size >= MAX_PROFILES)
    ) {
      waiting.push(of);
      continue;
    }
    woken.add(of.profile);
    save(of, { tried: new Date(now()) });
    const seen = await visit(of);
    /** Not this day's visit: tried again at the next check. */
    if (seen.outcome === 'later') {
      continue;
    }
    const at = new Date(now());
    const today = { day: local.day, at, outcome: seen.outcome };
    /** A failed visit says nothing of the session, so a new one stays new until a page answers. */
    if (seen.outcome === 'signed_out') {
      await askToSignIn(of, { ...today, stamp: of.stamp }, done);
      continue;
    }
    if (seen.outcome !== 'read') {
      save(of, today);
      continue;
    }
    if (last?.out) {
      await signIn.settle(person, last.matter);
      last = { ...last, out: false };
    }
    const known = new Set(last?.lines);
    if (known.size > 0 && seen.lines.some((line) => line.startsWith(SAYS) && !known.has(line))) {
      changed.push(of);
    }
    save(of, {
      ...today,
      stamp: of.stamp,
      out: false,
      gone: false,
      matter: null,
      truncated: seen.truncated,
      lines: [...new Set([...seen.lines, ...known])].slice(0, MAX_LINES),
    });
  }
  return { kept: [...kept.values()], changed, waiting };
}

const WORDS = {
  en: (name) => ({
    title: `Sign in to ${name} again`,
    brief: `Vera looks at ${name} once a day in your browser profile, and it asks to sign in. Nothing is retried until you have.`,
    question: `Take control of the browser profile and sign in to ${name}.`,
  }),
  it: (name) => ({
    title: `Accedi di nuovo a ${name}`,
    brief: `Vera guarda ${name} una volta al giorno nel tuo profilo del browser, e la pagina chiede l'accesso. Non riprova finché non l'hai fatto.`,
    question: `Prendi il controllo del profilo del browser e accedi a ${name}.`,
  }),
};

/**
 * The sign-in matter over the person's matters.
 * @param {object} deps `{ matters, standings: (userId, keys) => Promise<object[]>, languageOf }`
 */
function signInMatters({ matters, standings, languageOf }) {
  return {
    async ask(person, { key, name, voice }) {
      const language = String(await languageOf(person)).startsWith('it') ? 'it' : 'en';
      const words = WORDS[language](name);
      return matters.noteMatter(person.id, {
        voice,
        /** A new version each time, so a matter settled or answered before opens again. */
        sources: [{ kind: SIGN_IN, ref: key, version: new Date().toISOString() }],
        title: words.title,
        prepared: [
          { kind: 'brief', text: words.brief },
          { kind: 'question', text: words.question },
        ],
      });
    },
    settle: (person, matter) => matters.setMatterState(person.id, matter, 'settled'),
    done: async (person, matter) =>
      (await standings(person.id, [matter])).some((row) => row.state === 'used'),
  };
}

module.exports = {
  VISITS_BUDGET_MS,
  PAGE_REF,
  SIGN_IN,
  pageLines,
  pageOutcome,
  runVisits,
  signInMatters,
};
