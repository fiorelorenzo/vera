/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Initiative").
 *
 * The check for something new, in code, with no model call. For each person whose rounds run, at the installation's frequency:
 * each voice's connectors and chats are asked what they hold, compared with what they held last time, and a round is asked for
 * each voice with something new, and, at the start of the person's day, for a voice that also has a matter to check.
 *
 *   cursor   per person, voice and source, hashes of the items seen (`initiativecheck`). The first look at a source is its
 *            baseline and is not news. A source that cannot be read keeps its cursor and stops nothing else; it is tried again
 *            at the next check, never sooner.
 *   claim    one atomic write of `checkedAt`, so two heads (a roll keeps two up) never check one person at once.
 *   again    before each round the person and whether their rounds run are asked again. A round the plan's window stopped
 *            waits; one that ended on a limit or failed, with nothing written, is asked once more. A round stays `pending`
 *            until it ends, so a head that stops while it runs loses nothing.
 *   budget   a person's rounds take at most `PERSON_BUDGET_MS` of a pass; what is left is kept as `pending` and asked at
 *            the next check, so one person never holds the others for long.
 *   waiting  while the rounds do not run for a person (off, no model, the plan above 80%) nothing is read and no cursor
 *            moves, so what arrived meanwhile is news when they run again.
 */
const { logger } = require('@librechat/data-schemas');
const { LIMITS, MAX_MS } = require('./reader');
const { MORNING_HOUR, localTime } = require('./timezone');
const { isMessaging } = require('./messaging');

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const TICK_MS = 5 * MINUTE_MS;
const MAX_SEEN = 500;
/** The most items one round gives back to the next check. */
const MAX_BACK = 50;
/** The most items of other voices kept for a round that waits: the latest. */
const MAX_OTHERS = 300;
/** The time one person's rounds may take of a pass. */
const PERSON_BUDGET_MS = 10 * MINUTE_MS;

/**
 * @param {object} deps
 * @param {() => Promise<string[]>} deps.candidates the ids of the people who used the head lately
 * @param {(userId: string) => Promise<object | null>} deps.loadPerson null for one who is gone or being deleted
 * @param {(user: object) => Promise<{ on: boolean, everyMinutes: number } | null>} deps.fetchInitiative
 * @param {(user: object) => Promise<object[] | null>} deps.fetchSources the person's voices and their probes
 * @param {(user: object) => Promise<object>} deps.initiativeFor
 * @param {(user: object) => Promise<string>} deps.zoneOf the person's time zone
 * @param {(user: object, now: number) => Promise<Function>} deps.readerFor `sources.js`'s reader: `read(voice, source)` answers
 * the items `{ hash, id, subject? }`, `read.heads(source, ids)` their sender and subject
 * @param {(sort: { person: object, ref: string, voices: string[], items: object[] }) => Promise<{ voices: string[], cost: object }>}
 * [deps.sortItems] the voice of each new item of a box several voices read (`triage.js`)
 * @param {(round: object) => Promise<{ ended: string } | void>} deps.runRound
 * @param {(pass: { person: object, ref: string, voices: string[] }) => Promise<void>} deps.runLastPass the order and the opening
 * line over every voice, after rounds ran
 * @param {(args: { person: object, visits: object[], before: object[], local: object, visit: Function }) =>
 * Promise<{ kept: object[], changed: object[] }>} [deps.visitPages] the daily visits (`visits.js`), made after every source;
 * `visit` is the reader's own `page`
 * @param {(person: object, voice: string, day: string, zone: string) => Promise<boolean>} deps.hasMatters whether the voice has
 * a matter the start of `day` is worth a round for
 * @param {(pass: { person: object, voices: string[] }) => Promise<unknown>} [deps.pushUrgent] sends to the phone what cannot
 * wait (`urgent.js`), looked at at every check
 * @param {object} deps.store the `InitiativeCheck` methods
 * @param {(userId: string) => Promise<boolean>} [deps.gone] whether the person was erased meanwhile
 * @param {() => number} [deps.now]
 * @param {{ info: Function, warn: Function }} [deps.log]
 */
function createInitiativeCheck({
  candidates,
  loadPerson,
  fetchInitiative,
  fetchSources,
  initiativeFor,
  zoneOf,
  readerFor,
  runRound,
  runLastPass,
  hasMatters,
  visitPages,
  sortItems,
  pushUrgent,
  store,
  gone = async () => false,
  now = Date.now,
  log = logger,
}) {
  let timer = null;
  let running = false;

  /** The counts of both lists, by kind. */
  const withNews = (before = [], more = []) => {
    const counts = new Map(before.map(({ kind, count }) => [kind, count]));
    for (const { kind, count } of more) {
      counts.set(kind, (counts.get(kind) ?? 0) + count);
    }
    return [...counts].map(([kind, count]) => ({ kind, count }));
  };

  /** The items of both lists, each once; one that was given back stays so when it is new again. */
  const merged = (before = [], now = []) => {
    const items = new Map();
    for (const { kind, id, key, again, quiet, from } of [...before, ...now]) {
      const at = `${kind}|${id}`;
      const given = again || items.get(at)?.again;
      items.set(at, {
        kind,
        id,
        ...(key && { key }),
        ...(from && { from }),
        ...(given && { again: given }),
        ...(quiet && { quiet }),
      });
    }
    return [...items.values()];
  };

  /**
   * What an item names the source it came from by, so that a round that waits drops what its voice no longer reads: the box
   * of an account several voices read, else the server. Nothing for the person's own chats.
   */
  const fromOf = ({ kind, account, server }) =>
    (account ?? server) ? `${kind}|${account ?? server}` : undefined;

  /** What two calls of a sorting cost together. */
  const added = (cost, more) => ({
    calls: (cost?.calls ?? 0) + more.calls,
    promptTokens: (cost?.promptTokens ?? 0) + more.promptTokens,
    completionTokens: (cost?.completionTokens ?? 0) + more.completionTokens,
  });

  /**
   * Whose each new item is: its own voice's where one voice reads it, and where several read one box, the one `sortItems` gives
   * it to. `others` are, per voice, the items of its boxes that went to another.
   */
  async function sorted(person, ref, read, arrived, boxes) {
    const own = new Map([...arrived.keys()].map((id) => [id, []]));
    const others = new Map([...arrived.keys()].map((id) => [id, []]));
    let cost = null;
    for (const [id, items] of arrived) {
      for (const item of items) {
        const box = boxes.get(item.box);
        if (!sortItems || !box || box.voices.size < 2) {
          own.get(id).push(item);
        } else if (!box.items.has(item.id)) {
          box.items.set(item.id, item);
        }
      }
    }
    for (const [key, { source, voices, items, kind }] of boxes) {
      if (items.size === 0) {
        continue;
      }
      const list = [...items.values()];
      const heads = await read.heads(
        source,
        list.map(({ id }) => id),
      );
      const sort = await sortItems({
        person,
        ref,
        voices: [...voices],
        items: list.map((item) => ({ subject: item.subject, ...heads.get(item.id) })),
      });
      cost = added(cost, sort.cost);
      list.forEach(({ id }, index) => {
        for (const voice of voices) {
          (voice === sort.voices[index] ? own : others)
            .get(voice)
            .push({ kind, id, box: key, from: key });
        }
      });
    }
    return { own, others, cost };
  }

  /**
   * For a round of `voice`: whose the items are that it cites from a box it shares and was never given, sorted as new ones
   * are. Only what the box can describe is sorted: an id of another account is left as it is.
   * @returns {Promise<{ others: Array<{ voice: string, items: object[] }>, cost: object | null }>}
   */
  const citedSorter = (person, ref, read, boxes, voice) => async (cited) => {
    const theirs = new Map();
    let cost = null;
    for (const [key, { source, voices, kind }] of boxes) {
      const ids = cited.filter((item) => item.kind === kind).map(({ id }) => id);
      if (ids.length === 0 || voices.size < 2 || !voices.has(voice) || !source.head) {
        continue;
      }
      const heads = await read.heads(source, ids);
      const found = ids.filter((id) => heads.has(id));
      if (found.length === 0) {
        continue;
      }
      const sort = await sortItems({
        person,
        ref,
        voices: [...voices],
        items: found.map((id) => heads.get(id)),
      });
      cost = added(cost, sort.cost);
      found.forEach((id, index) => {
        const owner = sort.voices[index];
        if (owner !== voice) {
          theirs.set(owner, [...(theirs.get(owner) ?? []), { kind, id, from: key }]);
        }
      });
    }
    return { others: [...theirs].map(([owner, items]) => ({ voice: owner, items })), cost };
  };

  /**
   * The keys of the pages that start a round for `voice` now: one round for page news a day, from the morning on and once
   * every visit of theirs due today has been made. What cannot start one is marked on the visit and waits.
   */
  function pageNews(visited, voice, { day, hour }) {
    const mine = (visited?.kept ?? []).filter((visit) => visit.voice === voice);
    const changed = new Set((visited?.changed ?? []).map(({ key }) => key));
    const fresh = mine.filter((visit) => visit.untold || changed.has(visit.key));
    const hold =
      hour < MORNING_HOUR ||
      mine.some((visit) => visit.told === day) ||
      (visited?.waiting ?? []).some((visit) => visit.voice === voice);
    for (const visit of fresh) {
      visit.untold = hold;
      if (!hold) {
        visit.told = day;
      }
    }
    return hold ? [] : fresh.map(({ key }) => key);
  }

  /**
   * The pages a round reads, each with the ref its matters rest on (one profile and page) and the name its tools go by: two
   * services of one profile are two processes, so the second's are told apart.
   */
  function pagesOf(visits, keys) {
    const taken = new Map();
    return visits
      .filter(({ key, signedIn }) => signedIn && keys.includes(key))
      .map(({ profile, server, start, hosts, name, what }) => {
        const count = (taken.get(server) ?? 0) + 1;
        taken.set(server, count);
        return {
          server,
          start,
          hosts,
          name,
          what,
          ref: `${start}#page:${profile}`,
          prefix: count > 1 ? `${server}_${count}` : server,
        };
      });
  }

  async function urgent(person, voices) {
    if (!pushUrgent || voices == null) {
      return;
    }
    try {
      await pushUrgent({ person, voices: voices.map((voice) => voice.id) });
    } catch (error) {
      log.warn(`[initiative] ${person.id}: what cannot wait was not looked at (${error?.message})`);
    }
  }

  /** One claimed check of one person; returns the outcome word the log carries. */
  async function checkPerson(person, state, at) {
    const answer = await initiativeFor(person);
    if (!answer.runs) {
      /** The plan's window holds the rounds, which ask a model; a push asks none. */
      if (answer.reason === 'window') {
        await urgent(person, await fetchSources(person));
      }
      return answer.reason;
    }
    const voices = await fetchSources(person);
    if (voices == null) {
      return 'unavailable';
    }
    const zone = await zoneOf(person);
    const local = localTime(zone, at);
    const morning = local.hour >= MORNING_HOUR && state.day !== local.day;
    const read = await readerFor(person, at);
    const held = new Map((state.cursors ?? []).map((cursor) => [cursor.key, [...cursor.seen]]));
    /** A source that could not be read keeps what it had; one that is no longer there goes. */
    const cursors = [];
    const due = [];
    /** The new items of each voice's sources, and the boxes: what several voices read through one account. */
    const arrived = new Map();
    const boxes = new Map();
    /** Of the messaging chats, by voice and kind: those waiting now, with the message each waits since, and those with none. */
    const waitingNow = new Map();
    const answeredNow = new Set();
    for (const voice of voices) {
      arrived.set(voice.id, []);
    }
    /** Messaging last: an account is read chat by chat, and holds nothing else up. */
    const reads = voices
      .flatMap((voice) =>
        [...voice.sources, { kind: 'chats' }].map((source) => ({ voice, source })),
      )
      .sort((a, b) => Number(isMessaging(a.source.kind)) - Number(isMessaging(b.source.kind)));
    {
      for (const { voice, source } of reads) {
        const fresh = arrived.get(voice.id);
        const key = JSON.stringify([voice.id, source.server ?? '', source.kind]);
        const seen = held.get(key);
        let items;
        try {
          items = await read(voice.id, source);
          if (isMessaging(source.kind)) {
            for (const { id, hash } of items) {
              waitingNow.set(`${voice.id}|${source.kind}|${id}`, hash);
            }
            for (const id of items.answered ?? []) {
              answeredNow.add(`${voice.id}|${source.kind}|${id}`);
            }
          }
        } catch (error) {
          log.info(
            `[initiative] ${person.id}: ${source.kind} of ${voice.id} was skipped (${error?.message ?? error}${error?.why ? `: ${error.why}` : ''})`,
          );
          if (seen) {
            cursors.push({ key, seen });
          }
          continue;
        }
        const box = source.account ? `${source.kind}|${source.account}` : null;
        if (box) {
          const entry = boxes.get(box) ?? {
            kind: source.kind,
            source,
            voices: new Set(),
            items: new Map(),
          };
          entry.voices.add(voice.id);
          if (source.head) {
            entry.source = source;
          }
          boxes.set(box, entry);
        }
        const known = new Set(seen);
        for (const item of seen ? items.filter(({ hash }) => !known.has(hash)) : []) {
          fresh.push({
            from: fromOf(source),
            kind: source.kind,
            id: item.id,
            ...(item.key && { key: item.key }),
            subject: item.subject,
            box,
          });
        }
        const hashes = items.map(({ hash }) => hash);
        cursors.push({ key, seen: [...new Set([...hashes, ...(seen ?? [])])].slice(0, MAX_SEEN) });
      }
    }
    /** After every source, so no page holds up what else there is to read; one at a time, so never two on one profile. */
    const visits = voices.flatMap((voice) =>
      (voice.visits ?? []).map((visit) => ({ ...visit, voice: voice.id })),
    );
    const visited =
      visitPages && visits.length > 0
        ? await visitPages({
            person,
            visits,
            before: state.visits ?? [],
            local,
            visit: read.page,
          })
        : null;
    const { own, others, cost } = await sorted(person, answer.ref, read, arrived, boxes);
    /**
     * The voices whose items of a kind can be told to be the same things as a voice's: all they read of that kind is the one box
     * it reads too. A source names no box, so a voice that also reads another of the kind is compared with nobody.
     */
    const only = (voice, kind) => {
      const own = [...boxes.values()].filter((box) => box.kind === kind && box.voices.has(voice));
      const sources = voices.find(({ id }) => id === voice).sources;
      return own.length === 1 && sources.filter((source) => source.kind === kind).length === 1
        ? own[0]
        : null;
    };
    const sharedWith = (voice) => {
      const found = {};
      for (const { kind, voices: readers } of boxes.values()) {
        const box = only(voice, kind);
        if (box && readers === box.voices) {
          const others = [...readers].filter(
            (other) => other !== voice && only(other, kind) === box,
          );
          if (others.length > 0) {
            found[kind] = others;
          }
        }
      }
      return found;
    };

    /** A message answered since it was noticed, from a phone say, is no longer anybody's to look at. */
    const answered = (voice, { kind, id }) => {
      const at = `${voice}|${kind}|${id}`;
      return answeredNow.has(at) && !waitingNow.has(at);
    };
    /**
     * A round that waits, without the chats answered since and without what came from a source or a page its voice no longer
     * reads (a service its person turned off); its chats are counted from its items.
     */
    const stillDue = (voice, round) => {
      if (!round) {
        return round;
      }
      const reads = new Set(voice.sources.map(fromOf));
      const visits = new Set((voice.visits ?? []).map(({ key }) => key));
      /** How many of each kind, chats aside, were dropped as no longer read. */
      const dropped = new Map();
      const drop = (kind) => dropped.set(kind, (dropped.get(kind) ?? 0) + 1);
      let unread = false;
      const items = (round.items ?? []).filter((item) => {
        if (item.from && !reads.has(item.from)) {
          unread = true;
          if (!isMessaging(item.kind)) {
            drop(item.kind);
          }
          return false;
        }
        return !answered(voice.id, item);
      });
      const pages = round.pages?.filter((key) => visits.has(key));
      for (let gone = (round.pages?.length ?? 0) - (pages?.length ?? 0); gone > 0; gone -= 1) {
        unread = true;
        drop('page');
      }
      const news = round.news
        .filter(({ kind }) => !isMessaging(kind))
        .map(({ kind, count }) => ({ kind, count: count - (dropped.get(kind) ?? 0) }))
        .filter(({ count }) => count > 0);
      const emptied = news.length === 0 && !items.some(({ kind }) => isMessaging(kind));
      return emptied && (unread || round.news.some(({ kind }) => isMessaging(kind)))
        ? undefined
        : { ...round, news, items, ...(pages && { pages }) };
    };

    for (const voice of voices) {
      const waiting = stillDue(
        voice,
        (state.pending ?? []).find((round) => round.voice === voice.id),
      );
      /** All that is new and its own, to count what it looked at; it is told only those of a box others read too. */
      const items = merged(
        waiting?.items,
        own
          .get(voice.id)
          .map((item) => ({ ...item, quiet: !(boxes.get(item.box)?.voices.size > 1) })),
      );
      const counts = new Map();
      for (const { kind } of own.get(voice.id).filter(({ kind }) => !isMessaging(kind))) {
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
      }
      for (const { kind, count } of waiting?.news ?? []) {
        counts.set(kind, (counts.get(kind) ?? 0) + count);
      }
      const pageKeys = [
        ...new Set([...(waiting?.pages ?? []), ...pageNews(visited, voice.id, local)]),
      ];
      const added = pageKeys.length - (waiting?.pages?.length ?? 0);
      if (added > 0) {
        counts.set('page', (counts.get('page') ?? 0) + added);
      }
      /** A chat is one, however often it was noticed. */
      for (const { kind } of items.filter(({ kind }) => isMessaging(kind))) {
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
      }
      /** News that arrived since gives the round its second chance back. */
      const retried = waiting?.retried === true && own.get(voice.id).length === 0;
      if (
        counts.size === 0 &&
        !waiting &&
        !(morning && (await hasMatters(person, voice.id, local.day, zone)))
      ) {
        continue;
      }
      due.push({
        voice,
        waited: waiting != null,
        retried,
        reason: counts.size > 0 ? 'new' : 'day',
        news: [...counts].map(([kind, count]) => ({ kind, count })),
        items,
        pageKeys,
        shared: sharedWith(voice.id),
        others: merged(waiting?.others, others.get(voice.id))
          .filter((item) => !answered(voice.id, item))
          .slice(-MAX_OTHERS),
      });
    }
    /** Those that waited go first, so a voice late in the list is not left behind for good. */
    due.sort((a, b) => Number(b.waited) - Number(a.waited));
    const kept = ({ voice, reason, news, items, others, retried, pageKeys }) => ({
      voice: voice.id,
      reason,
      news,
      ...(items?.length ? { items } : {}),
      ...(others?.length ? { others } : {}),
      ...(retried ? { retried } : {}),
      ...(pageKeys?.length ? { pages: pageKeys } : {}),
    });
    /**
     * Saved before any round, with every round due as pending: a failure or a head that stops never asks an earlier voice
     * again, and loses none that was not asked yet.
     */
    await store.saveInitiativeCheck(person.id, {
      cursors,
      ...(visited && { visits: visited.kept }),
      pending: due.map(kept),
      ...(morning ? { day: local.day } : {}),
    });
    const started = now();
    const later = [];
    let rounds = 0;
    let current = answer;
    /** What sorting the new items cost is on the first round's record. */
    let sorting = cost;
    for (const [index, entry] of due.entries()) {
      const { voice, reason, news, items, others, shared, retried, pageKeys } = entry;
      /** The addresses are the Settings service's, as it says them now: only which pages changed was kept. */
      const pages = pagesOf(voice.visits ?? [], pageKeys);
      const round = { voice, reason, news, items, others, shared, pageKeys, pages };
      /** As it is kept to be asked again: its items have then had their second try. */
      const again = () =>
        kept({ ...round, items: items.map((item) => ({ ...item, again: true })), retried: true });
      if (index > 0) {
        if (now() - started + MAX_MS > PERSON_BUDGET_MS) {
          later.push(...due.slice(index).map(kept));
          break;
        }
        /** The rounds before took minutes: the person may have left or switched them off, and the plan filled up. */
        if ((await loadPerson(person.id)) == null) {
          break;
        }
        current = await initiativeFor(person);
        if (!current.runs) {
          later.push(...due.slice(index).map(kept));
          break;
        }
      }
      /** Kept, as a round already tried, until it has ended: a head that stops here asks it once more. */
      await store.saveInitiativeCheck(person.id, {
        pending: [...later, kept({ ...round, retried: true }), ...due.slice(index + 1).map(kept)],
      });
      try {
        const outcome = await runRound({
          ...round,
          /** By `<kind>|<chat>`: what each chat waiting now has said, so a matter on it opens again for something new. */
          chatVersions: new Map(
            [...waitingNow]
              .filter(([at]) => at.startsWith(`${voice.id}|`))
              .map(([at, hash]) => [at.slice(voice.id.length + 1), hash]),
          ),
          person,
          ref: current.ref,
          account: current.account,
          at: new Date(at),
          ...(sorting && { cost: sorting }),
          ...(sortItems && { sortCited: citedSorter(person, current.ref, read, boxes, voice.id) }),
        });
        sorting = null;
        /** What this round cited and belongs to another voice goes to that voice's round, this check's or the next. */
        for (const { voice: owner, items: given } of outcome?.handed ?? []) {
          const counts = new Map();
          for (const { kind } of given) {
            counts.set(kind, (counts.get(kind) ?? 0) + 1);
          }
          const news = [...counts].map(([kind, count]) => ({ kind, count }));
          const ahead = due.slice(index + 1).find((entry) => entry.voice.id === owner);
          const waiting = ahead ?? later.find((entry) => entry.voice === owner);
          if (waiting) {
            waiting.news = withNews(waiting.news, news);
            waiting.items = merged(waiting.items, given);
          } else {
            later.push(kept({ voice: { id: owner }, reason: 'new', news, items: given }));
          }
        }
        /** Asked once more only where it ran out before handing anything over: one that did would only spend it again. */
        /** What a round at its limit never looked at comes back at the next check, an item once. */
        const atLimit = outcome?.limit != null || LIMITS.has(outcome?.ended);
        const back = atLimit
          ? (outcome.unseen ?? []).filter((item) => !item.again).slice(0, MAX_BACK)
          : [];
        if (LIMITS.has(outcome?.ended) && !retried) {
          later.push(again());
        } else if (back.length > 0) {
          const counts = new Map();
          for (const { kind } of back) {
            counts.set(kind, (counts.get(kind) ?? 0) + 1);
          }
          later.push(
            kept({
              voice,
              reason: 'new',
              news: [...counts].map(([kind, count]) => ({ kind, count })),
              items: back.map((item) => ({ ...item, again: true })),
              others,
              retried: true,
            }),
          );
        }
        rounds += 1;
      } catch (error) {
        log.warn(
          `[initiative] ${person.id}: the round of ${round.voice.id} failed (${error?.message})`,
        );
        /** The plan filled up while it ran: it waits like the others. Any other failure is tried once more. */
        if (error?.message === 'window') {
          later.push(kept({ ...round, retried }));
        } else if (!retried) {
          later.push(kept({ ...round, retried: true }));
        }
      }
    }
    await store.saveInitiativeCheck(person.id, { pending: later });
    /** Asked again: the rounds took minutes, and the pass is one more call. */
    const final = rounds > 0 && (await loadPerson(person.id)) ? await initiativeFor(person) : null;
    if (final?.runs) {
      try {
        await runLastPass({ person, ref: final.ref, voices: voices.map((voice) => voice.id) });
      } catch (error) {
        log.warn(`[initiative] ${person.id}: the last pass failed (${error?.message})`);
      }
    }
    /** At every check, not only after rounds: what the night held back goes out in the morning. */
    await urgent(person, voices);
    /** Looked at after the writes, so an account deleted meanwhile keeps nothing. */
    if ((await loadPerson(person.id)) == null) {
      await store.deleteInitiativeCheckByUser(person.id);
    }
    return `${rounds} rounds`;
  }

  /** One pass over the people who may be due. Resolves with the outcome per person checked. */
  async function tick() {
    if (running) {
      return [];
    }
    running = true;
    const outcomes = [];
    try {
      let installation = null;
      for (const userId of await candidates()) {
        try {
          const person = await loadPerson(userId);
          if (person == null) {
            continue;
          }
          installation ??= await fetchInitiative(person);
          if (!installation?.on) {
            break;
          }
          const at = now();
          let dueBefore = at - installation.everyMinutes * MINUTE_MS + MINUTE_MS;
          /**
           * Once a day is once a local day, from the morning on: counted from the last check, a person first checked at
           * night would be checked at night forever. Otherwise a check a tick early still counts as due, or each one
           * would drift a tick later.
           */
          if (installation.everyMinutes * MINUTE_MS >= DAY_MS) {
            const { hour, minute } = localTime(await zoneOf(person), at);
            if (hour < MORNING_HOUR) {
              continue;
            }
            dueBefore = at - ((hour - MORNING_HOUR) * 60 + minute + 1) * MINUTE_MS;
          }
          const state = await store.claimInitiativeCheck(userId, new Date(dueBefore), new Date(at));
          if (state == null) {
            continue;
          }
          const outcome = await checkPerson(person, state, at);
          /** Erased while their sources were read: the record the check just wrote goes too. */
          if (await gone(userId)) {
            await store.deleteInitiativeCheckByUser(userId);
          }
          outcomes.push({ userId, outcome });
          log.info(`[initiative] ${userId}: checked, ${outcome}`);
        } catch (error) {
          log.warn(`[initiative] ${userId}: check failed (${error?.message ?? error})`);
        }
      }
    } catch (error) {
      log.warn(`[initiative] a pass failed: ${error?.message ?? error}`);
    } finally {
      running = false;
    }
    return outcomes;
  }

  function start() {
    if (timer != null) {
      return false;
    }
    timer = setInterval(() => void tick(), TICK_MS);
    timer.unref?.();
    return true;
  }

  return { start, tick };
}

module.exports = { TICK_MS, MORNING_HOUR, PERSON_BUDGET_MS, localTime, createInitiativeCheck };
