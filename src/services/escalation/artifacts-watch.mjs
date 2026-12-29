// The push for a new artifact. An agent publishes a sketch, a set of options or a diagram
// through the artifacts service into the box's artifacts directory, one subdirectory per
// artifact holding `index.html` and `artifact.json`; this finds the ones nobody was told about and
// sends one Web Push, which opens `/artifacts/<slug>` in the head.
//
// It lives in the escalation service because that is the process that already sends pushes and
// holds the VAPID key (the head's container never does). It writes nothing but its own state file
// and never calls into the head: the directory is the whole interface.
//
// The rules, each of which a test pins:
//   - once: a pushed artifact is remembered in `statePath`, so a restart does not send it again. The
//     key is the slug: published again after a close it is a new artifact and is pushed again, while one
//     replaced where it is (a correction) is not told twice.
//   - together: artifacts published within `GROUP_MS` of one another make one push for each person, which counts them and opens the
//     list. A new one therefore waits until the oldest of those not yet told is `GROUP_MS` old.
//   - never the old: an artifact created more than `WINDOW_MS` before this watcher started is
//     recorded as seen and never pushed. The window is what lets one made while the service was
//     restarting still announce itself.
//   - a push that reached nobody (no subscription, every device refusing) is retried on the next
//     pass until `RETRY_MS` after the artifact was created, then given up on.
//   - tagged `artifact-<slug>`, or `artifacts-<slug>` for several told together: the shape the cross-device close names. Handling
//     it on one device clears it on the others, and the artifact being closed (its directory gone) clears it everywhere, a shared
//     push once every artifact it told of is gone.
//
// The manifest names the person an artifact is for (`userId`, stamped by the artifacts service from the signed identity) and,
// once they share it, the people it is shared with (`share`: `everyone`, or the `users` named, read with the same
// rules as the service, `src/tenant/artifact-share.mjs`). The audience is that person, then the named people, then (shared with
// everyone) every person that has a push subscription. Where the installation has teams, "everyone" is the installation's own
// team and is pushed to nobody, and no team is: the owner and those named alone are told, and what was pushed before stays. Each is pushed once; the ledger keeps who was pushed (`userIds`, and the
// single `userId` an older ledger holds still reads). A person added later is pushed on the next pass, a person taken off the
// share has the notification closed on the next pass while the artifact still exists, and a closed artifact closes it for every
// person recorded, one `close` each. An artifact with no `userId` is nobody's: nothing is pushed for it, said once by its slug.
//
// Everything in a manifest is data written by an agent: the title is clipped and shown as
// text, `slug` has to equal the directory's own name, and only a real directory holding a real
// regular file is read (never a symlink, never a file over `MANIFEST_MAX_BYTES`).
import fs from "node:fs";
import path from "node:path";
import { isTag } from "../../shared/push-tags.mjs";
import { ownerOf } from "../../tenant/scope.mjs";
import { USER_ID, readShare } from "../../tenant/artifact-share.mjs";

/** The slug contract of the corpus command: also the only directory names read here. */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/;
export const artifactTag = (slug) => `artifact-${slug}`;
export const artifactPath = (slug) => `/artifacts/${slug}`;
/** Where a push of several artifacts opens: the list of them. */
export const ARTIFACTS_PATH = "/artifacts";
/** Artifacts published within this long of one another make one push. */
export const GROUP_MS = 60_000;
/** A page replaced this long after it was told is news again, whatever stands on a device. */
export const CORRECTION_MS = 24 * 3600_000;
/** Time for a push held back from the phone to arrive and be recorded: a replacement this soon is a correction. */
export const SETTLING_MS = 5 * 60_000;

/** An artifact made this long before the watcher started still counts as new. */
export const WINDOW_MS = 10 * 60 * 1000;
/** How long after its creation a push that reached no device is retried. */
export const RETRY_MS = 10 * 60 * 1000;
/** A record of a deleted artifact is kept this long (artifacts live 14 days), then forgotten. */
export const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
export const MANIFEST_MAX_BYTES = 16 * 1024;
const TITLE_MAX = 160;

const clip = (value, max) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/**
 * The artifacts in `dir` that have a usable manifest: `[{ slug, title, questions, createdAt, createdMs, userId?, share? }]`, `questions`
 * counting the ones a person must still answer.
 * A directory that is not a slug, a dot directory (a publish in progress is staged as `.tmp-*`), a
 * symlink, or one whose manifest is missing, oversized, not JSON, not naming its own slug or without a
 * title and a date is skipped, not an error. A missing `dir` is an empty list.
 */
export function readManifests(dir) {
  return scanArtifacts(dir).manifests;
}

/**
 * One look at `dir`: `manifests` as `readManifests` returns them, `slugs` every slug-named entry the listing showed
 * (usable manifest or not: an artifact is closed when its directory is gone, not when its manifest is unreadable), and
 * `complete`, false when the directory could not be listed for any reason but not existing. A missing directory is a
 * complete, empty look (nothing is published); an unreadable one is not, and the caller must not conclude anything
 * from what it did not see.
 */
export function scanArtifacts(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    return { manifests: [], slugs: new Set(), complete: error?.code === "ENOENT" };
  }
  const out = [];
  const slugs = new Set();
  for (const slug of names) {
    if (!SLUG_PATTERN.test(slug)) continue;
    slugs.add(slug);
    try {
      const root = path.join(dir, slug);
      if (!fs.lstatSync(root).isDirectory()) continue;
      const file = path.join(root, "artifact.json");
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > MANIFEST_MAX_BYTES) continue;
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      const createdMs = Date.parse(raw?.createdAt);
      const title = clip(raw?.title, TITLE_MAX);
      if (raw?.slug !== slug || !title || !Number.isFinite(createdMs)) continue;
      const questions = Array.isArray(raw.questions) ? raw.questions.filter((q) => q && !q.optional && !q.answer).length : 0;
      out.push({ slug, title, questions, createdAt: new Date(createdMs).toISOString(), createdMs, ...(typeof raw.userId === "string" && USER_ID.test(raw.userId) ? { userId: raw.userId } : {}), ...(readShare(raw.share) ? { share: readShare(raw.share) } : {}), ...(typeof raw.machine?.name === "string" ? { machine: { name: clip(raw.machine.name, 60), push: raw.machine.push !== false } } : {}) });
    } catch {
      /** Vanished between the listing and the read (a close), or half written: the next pass sees it. */
    }
  }
  return { manifests: out, slugs, complete: true };
}

/** The people a ledger record pushed to: `userIds`, or for a record written before sharing the one `userId` it was for. */
function recipientsOf(rec) {
  const ids = Array.isArray(rec?.userIds) ? rec.userIds : rec?.outcome === "sent" ? [rec.userId] : [];
  return [...new Set(ids.filter((id) => typeof id === "string" && USER_ID.test(id)))];
}

const namesIn = (rec, userId) => rec.userId === userId || Boolean(rec.userIds?.includes(userId)) || Boolean(rec.gaveUp?.includes(userId)) || Object.hasOwn(rec.tags ?? {}, userId);

/**
 * The ledger's erasure (`../../erasure`): how many records name an account, and taking it out of who was pushed, whom a push was given up for and
 * whose tag is kept. `state` is the running watcher's, or else read from the file.
 */
export function artifactsLedger(statePath, state = loadState(statePath, () => {})) {
  return {
    names: (userId) => Object.values(state.pushed).filter((rec) => namesIn(rec, userId)).length,
    forget(userId) {
      const theirs = Object.values(state.pushed).filter((rec) => namesIn(rec, userId));
      for (const rec of theirs) {
        if (rec.userId === userId) {
          delete rec.userId;
          /** An empty list: the record was pushed, to nobody who is left. */
          rec.userIds ??= [];
        }
        for (const list of ["userIds", "gaveUp"]) if (rec[list]) rec[list] = rec[list].filter((id) => id !== userId);
        if (rec.tags) delete rec.tags[userId];
      }
      if (theirs.length > 0) saveState(statePath, state);
      return theirs.length;
    },
  };
}

function loadState(file, log) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.pushed && typeof parsed.pushed === "object") return { pushed: { ...parsed.pushed } };
  } catch (error) {
    if (error.code !== "ENOENT") log(`artifacts state unreadable, starting empty: ${error.message}`);
  }
  return { pushed: {} };
}

function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** The tag a person's push for this artifact went out under: its own, or the one it shared with others told together. */
const tagFor = (rec, slug, who) => rec.tags?.[String(who)] ?? artifactTag(slug);

/**
 * @param {object} deps
 * @param {string} deps.dir the artifacts root
 * @param {string} deps.statePath where the pushed ledger is kept
 * @param {(payload: object, opts: { userId: string }) => Promise<{ sent?: number, escalation?: object, reason?: string, failed?: string[] }>} deps.push `pushToSubscribers`; `userId` is the person this push is for (its owner or someone it is shared with)
 * @param {(tags: string[], opts: { userId: string }) => Promise<unknown>} [deps.close] `closeNotifications({ tags, userId })`, for artifacts that were closed or no longer shared with a person (one call per person)
 * @param {() => string[]} [deps.subscribers] the user ids that have a push subscription, who an artifact shared with everyone goes to
 * @param {() => boolean} [deps.teamsOn] whether the installation has teams: "everyone" is then the installation's own team, and a share with a team pushes nobody
 * @param {() => ReturnType<typeof import("../notify/notifications.mjs").notificationsIn>} deps.words the notifications in the tenant's language
 * @param {() => number} [deps.now]
 * @param {number} [deps.startedAt] when this watcher began; the age rule counts back from it
 * @param {number} [deps.groupMs] how long a new artifact waits for others to be told with it
 * @param {(tag: string) => boolean} [deps.standing] whether the notification under a tag is still on a device (`notificationStanding`)
 * @param {(line: string) => void} [deps.log]
 */
export function createArtifactsWatch({ dir, statePath, push, close = async () => {}, subscribers = () => [], teamsOn = () => false, gone: erased = () => false, words, now = Date.now, startedAt = now(), groupMs = GROUP_MS, standing = () => true, log = () => {} }) {
  const state = loadState(statePath, log);
  const complained = new Set();
  /** When each person's push for an artifact was first tried here: a late share is retried for `RETRY_MS` from then, not from the artifact's creation. */
  const firstTry = new Map();

  /** Records are saved after every change: a crash after a push must not repeat it. */
  const keep = () => saveState(statePath, state);
  const recipients = (rec) => recipientsOf(rec);

  /** Who an artifact is for right now: its owner, the people it is named to and, when it is shared with everyone, every person that has a device. One that names nobody is for nobody. */
  function audienceOf(m) {
    const out = [];
    const add = (id) => {
      if (!out.includes(id) && !erased(id)) out.push(id);
    };
    if (!ownerOf(m.userId)) return out;
    add(m.userId);
    for (const id of m.share?.users ?? []) add(id);
    if (m.share?.everyone) {
      let ids = [];
      try {
        ids = subscribers();
      } catch (error) {
        log(`reading who has a device failed: ${String(error?.message ?? error)}`);
      }
      for (const id of Array.isArray(ids) ? ids : []) if (typeof id === "string" && USER_ID.test(id)) add(id);
    }
    return out;
  }

  /** One push to `who` for these artifacts; true when it reached a device or is scheduled to. */
  async function tell(who, items) {
    const slug = items[0].m.slug;
    const tag = items.length === 1 ? artifactTag(slug) : `artifacts-${slug}`;
    let result;
    try {
      const said = words().artifacts(items.map(({ m }) => ({ title: m.title, questions: m.questions, machine: m.machine?.name })));
      result = await push({ ...said, tag, path: items.length === 1 ? artifactPath(slug) : ARTIFACTS_PATH }, { userId: who });
    } catch (error) {
      result = { sent: 0, reason: String(error?.message ?? error) };
    }
    /** A phone held behind an active desktop is a push scheduled, not a push lost. */
    const ok = result?.sent > 0 || Boolean(result?.escalation);
    return { ok, tag, why: result?.reason ?? result?.failed?.join("; ") ?? "no reason" };
  }

  async function tick() {
    const at = now();
    const { manifests, slugs: present, complete } = scanArtifacts(dir);

    const work = [];
    for (const m of manifests) {
      if (!ownerOf(m.userId)) {
        if (!complained.has(m.slug)) {
          complained.add(m.slug);
          log(`artifact ${m.slug} names no person: nobody is told of it`);
        }
        continue;
      }
      const known = state.pushed[m.slug];
      /** Replaced where it is while its notification stands: a correction, told already. */
      const stands = () => at - known.at < SETTLING_MS || recipients(known).some((who) => standing(tagFor(known, m.slug, who)));
      if (known && known.createdAt !== m.createdAt && known.outcome === "sent" && !known.closedAt && at - known.at < CORRECTION_MS && stands()) {
        known.createdAt = m.createdAt;
        keep();
      }
      const fresh = !(known && known.createdAt === m.createdAt);
      if (!fresh && known.outcome !== "sent") continue;
      /** A machine whose notifications are switched off publishes without a push. */
      if (fresh && (m.machine?.push === false || m.createdMs < startedAt - WINDOW_MS)) {
        state.pushed[m.slug] = { createdAt: m.createdAt, at, outcome: "old" };
        keep();
        continue;
      }
      if (!isTag(artifactTag(m.slug))) continue;
      const readers = audienceOf(m);
      /* With teams, "everyone" is a team like the others: it is told of nothing, and what was once pushed to somebody stays. */
      const audience = m.share?.everyone && teamsOn() ? readers.filter((who) => who === m.userId || m.share.users?.includes(who)) : readers;
      const had = fresh ? [] : recipients(known);
      const gaveUp = new Set(fresh ? [] : (known.gaveUp ?? []).filter((id) => audience.includes(id)));
      work.push({ m, fresh, known, readers, audience, had, delivered: [...had], gaveUp, tags: fresh ? {} : { ...known.tags } });
    }

    const news = work.filter((item) => item.fresh);
    const held = news.length > 0 && at - Math.min(...news.map((item) => item.m.createdMs)) < groupMs;
    const due = new Map();
    for (const item of work) {
      if (item.fresh && held) continue;
      for (const who of item.audience) {
        if (!item.delivered.includes(who) && !item.gaveUp.has(who)) due.set(who, [...(due.get(who) ?? []), item]);
      }
    }

    for (const [who, items] of due) {
      const { ok, tag, why } = await tell(who, items);
      for (const item of items) {
        const { m, fresh } = item;
        const mark = `${m.slug}|${m.createdAt}|${who}`;
        if (ok) {
          item.delivered.push(who);
          if (tag !== artifactTag(m.slug)) item.tags[String(who)] = tag;
          else delete item.tags[String(who)];
          complained.delete(mark);
          firstTry.delete(mark);
          log(`artifact ${m.slug} -> push sent${who === null ? "" : ` to ${who}`}`);
          continue;
        }
        if (!firstTry.has(mark)) firstTry.set(mark, at);
        const since = fresh ? m.createdMs : firstTry.get(mark);
        if (at - since > RETRY_MS) {
          item.gaveUp.add(who);
          firstTry.delete(mark);
          log(`artifact ${m.slug}: no device took the push${who === null ? "" : ` of ${who}`}, giving up (${why})`);
        } else if (!complained.has(mark)) {
          complained.add(mark);
          log(`artifact ${m.slug}: no device took the push${who === null ? "" : ` of ${who}`} yet, will retry (${why})`);
        }
      }
    }

    /** Whether another artifact still published tells `who` under the same push, which then stays. */
    const stillTold = (tag, who, gone) =>
      Object.entries(state.pushed).some(([slug, rec]) => rec.outcome === "sent" && !rec.closedAt && present.has(slug) && !gone.has(slug) && tagFor(rec, slug, who) === tag && recipients(rec).includes(who));

    for (const { m, fresh, known, readers, audience, had, delivered, gaveUp, tags } of work) {
      if (fresh && held) continue;
      /** A person the artifact is no longer shared with (or everyone turned off) has its notification taken off their devices while it still exists. */
      for (const who of had) {
        if (readers.includes(who)) continue;
        try {
          const tag = tagFor(known, m.slug, who);
          if (!stillTold(tag, who, new Set([m.slug]))) await close([tag], { userId: who });
          delivered.splice(delivered.indexOf(who), 1);
          delete tags[String(who)];
          log(`artifact ${m.slug} no longer shared with ${who ?? "the owner"}: notification closed`);
        } catch (error) {
          log(`closing the notification of an artifact no longer shared failed: ${String(error?.message ?? error)}`);
        }
      }

      const shared = Object.keys(tags).length ? { tags } : {};
      if (fresh) {
        if (delivered.length) state.pushed[m.slug] = { createdAt: m.createdAt, at, outcome: "sent", userIds: delivered, ...shared, ...(gaveUp.size ? { gaveUp: [...gaveUp] } : {}) };
        else if (audience.every((who) => gaveUp.has(who))) state.pushed[m.slug] = { createdAt: m.createdAt, at, outcome: "unreached" };
        else continue;
        keep();
      } else {
        const same = Array.isArray(known.userIds) && JSON.stringify(known.userIds) === JSON.stringify(delivered) && JSON.stringify(known.gaveUp ?? []) === JSON.stringify([...gaveUp]) && JSON.stringify(known.tags ?? {}) === JSON.stringify(tags);
        if (!same) {
          known.userIds = delivered;
          delete known.userId;
          if (shared.tags) known.tags = shared.tags;
          else delete known.tags;
          if (gaveUp.size) known.gaveUp = [...gaveUp];
          else delete known.gaveUp;
          keep();
        }
      }
    }

    /** A closed artifact (its directory is gone) takes its notification off every device, once. */
    /** Only from a complete look: a listing that failed (permissions, I/O) shows nothing, which is not "all closed". */
    const closed = complete ? Object.entries(state.pushed).filter(([slug, rec]) => rec.outcome === "sent" && !rec.closedAt && !present.has(slug)) : [];
    const gone = new Set(closed.map(([slug]) => slug));
    /** One close per person: a close names the devices it may reach, and another person's are not among them. */
    const byUser = new Map();
    for (const entry of closed) for (const who of recipients(entry[1])) byUser.set(who, [...(byUser.get(who) ?? []), entry]);
    const failed = new Set();
    for (const [userId, entries] of byUser) {
      const closing = [...new Set(entries.map(([slug, rec]) => tagFor(rec, slug, userId)))].filter((tag) => !stillTold(tag, userId, gone));
      if (closing.length === 0) continue;
      try {
        await close(closing, { userId });
      } catch (error) {
        for (const [slug] of entries) failed.add(slug);
        log(`closing the notification of a closed artifact failed: ${String(error?.message ?? error)}`);
      }
    }
    let closedNow = false;
    for (const [slug, rec] of closed) {
      if (failed.has(slug)) continue;
      rec.closedAt = at;
      closedNow = true;
    }
    if (closedNow) keep();

    let pruned = false;
    for (const [slug, rec] of complete ? Object.entries(state.pushed) : []) {
      if (!present.has(slug) && (rec.closedAt || rec.outcome !== "sent") && at - rec.at > KEEP_MS) {
        delete state.pushed[slug];
        pruned = true;
      }
    }
    if (pruned) keep();
  }

  return { tick, state, ...artifactsLedger(statePath, state) };
}
