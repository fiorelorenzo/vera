/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * The daily visit: once a local day the check reads, through the guard's read mode, the page of each service a voice has no
 * connector of and its browser profile is signed in to. Which service, voice and address is the Settings service's answer
 * (`visits` of `/v1/initiative/sources`); nothing here chooses one.
 *
 * Kept per profile and service: the day it was visited, and hashes of the lines that carry words or numbers, with the times
 * taken out, so "3 min ago" is no news. A line not seen before is news; the first visit is the baseline. No text of a page is
 * kept or logged.
 *
 * A page that asks to sign in, or a sign-in the detector no longer sees, is one matter asking the person to sign in again, and
 * the page is left alone until the sign-in is back: the detector sees it again or sees a new session, or the person marks the
 * matter done.
 */
const { createHash } = require('node:crypto');
const { MORNING_HOUR } = require('./timezone');

/** The most one check of one person spends on visits; what is left is visited at the next. */
const VISITS_BUDGET_MS = 3 * 60 * 1000;
/** A page with fewer lines than this did not load. */
const MIN_LINES = 5;
const MAX_LINES = 2000;
/** The kind of the source a sign-in matter rests on. */
const SIGN_IN = 'signin';

const UNIT =
  '(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?|mo|months?|y|years?|second[oi]|minut[oi]|or[ae]|giorn[oi]|settiman[ae]|mes[ei]|ann[oi])';
/** What says when, relative to the moment of reading, and so differs at every reading of the same page. */
const TIMES = [
  new RegExp(`\\b(?:in )?(?:\\d+|an?|un[ao']?) ?${UNIT}\\.?(?: (?:ago|fa|left))`, 'g'),
  new RegExp(`\\bin \\d+ ?${UNIT}\\b`, 'g'),
  /\b\d+ ?(?:s|m|h|d|w)\b/g,
  /\b\d{1,2}[:.]\d{2}(?: ?[ap]\.?m\.?)?/g,
  /\b(?:just now|now|today|yesterday|tomorrow|adesso|poco fa|oggi|ieri|domani|last seen)\b/g,
  /\b(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|satur|sun)(?:day)?\b/g,
  /(?<![a-zà-ù])(?:luned|marted|mercoled|gioved|venerd)ì|\b(?:sabato|domenica)\b/g,
];

/** The hashes of what a tree says: each node's words and value, without its uid, its address and any time. */
function pageLines(tree) {
  const found = new Set();
  for (const line of tree.split('\n')) {
    const node = /^\s*uid=\S+ (\S+) "(.*?)"(?: (.*))?$/.exec(line);
    /** A line with no words of a node's own says nothing; one with no uid is the rest of a name that runs over lines. */
    let text = /^\s*uid=|^\[left out:/.test(line) ? '' : line;
    if (node) {
      text = `${node[2]} ${/\bvalue="([^"]*)"/.exec(node[3] ?? '')?.[1] ?? ''}`;
    }
    const said = TIMES.reduce((rest, time) => rest.replace(time, ' '), text.toLowerCase())
      .replace(/\s+/g, ' ')
      .trim();
    if (/[\p{L}\p{N}]/u.test(said)) {
      found.add(createHash('sha256').update(said).digest('base64url').slice(0, 16));
    }
    if (found.size >= MAX_LINES) {
      break;
    }
  }
  return [...found];
}

/** What the read mode answered, as the visit's outcome. */
function pageOutcome({ text, isError }) {
  if (isError) {
    if (text.startsWith('signed_out')) {
      return { outcome: 'signed_out' };
    }
    return { outcome: text.startsWith('Not read: a person') ? 'held' : 'failed' };
  }
  const lines = pageLines(text);
  return lines.length < MIN_LINES ? { outcome: 'failed' } : { outcome: 'read', lines };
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
 * @returns {Promise<{ kept: object[], changed: object[] }>} `changed`: the visits whose page says something new
 */
async function runVisits({ person, visits, before = [], local, visit, signIn, now = Date.now }) {
  const kept = new Map(before.map((entry) => [entry.key, { ...entry }]));
  const changed = [];
  const started = now();
  const save = (of, more) =>
    kept.set(of.key, {
      ...kept.get(of.key),
      key: of.key,
      server: of.server,
      voice: of.voice,
      name: of.name,
      ...more,
    });
  const askToSignIn = async (of, more) => {
    const matter = kept.get(of.key)?.matter ?? (await signIn.ask(person, of));
    save(of, { ...more, out: true, matter });
  };
  /** The longest unvisited first, so none is always the one the budget leaves out. */
  const due = [...visits].sort((a, b) =>
    String(kept.get(a.key)?.day ?? '').localeCompare(String(kept.get(b.key)?.day ?? '')),
  );
  for (const of of due) {
    let last = kept.get(of.key);
    if (!of.signedIn) {
      /** Only a sign-in that was used once can be lost. */
      if (last) {
        await askToSignIn(of, { gone: true, outcome: 'signed_out' });
      }
      continue;
    }
    if (last?.out) {
      const back = last.gone || last.stamp !== of.stamp || (await signIn.done(person, last.matter));
      if (!back) {
        continue;
      }
      await signIn.settle(person, last.matter);
      save(of, { out: false, gone: false, matter: null, day: null });
      last = kept.get(of.key);
    }
    if (
      local.hour < MORNING_HOUR ||
      last?.day === local.day ||
      now() - started >= VISITS_BUDGET_MS
    ) {
      continue;
    }
    const seen = await visit(of);
    /** A person had the profile: not this day's visit, tried again at the next check. */
    if (seen.outcome === 'held') {
      continue;
    }
    const at = new Date(now());
    const today = { day: local.day, at, outcome: seen.outcome, stamp: of.stamp };
    if (seen.outcome === 'signed_out') {
      await askToSignIn(of, today);
      continue;
    }
    if (seen.outcome !== 'read') {
      save(of, today);
      continue;
    }
    const known = new Set(last?.lines);
    if (known.size > 0 && seen.lines.some((line) => !known.has(line))) {
      changed.push(of);
    }
    save(of, {
      ...today,
      lines: [...new Set([...seen.lines, ...known])].slice(0, MAX_LINES),
    });
  }
  return { kept: [...kept.values()], changed };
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
  SIGN_IN,
  pageLines,
  pageOutcome,
  runVisits,
  signInMatters,
};
