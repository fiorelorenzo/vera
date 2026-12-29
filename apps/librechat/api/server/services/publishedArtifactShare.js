const { SLUG, readManifest } = require('./publishedArtifacts');
const { callService, refusal, READ_ONLY } = require('./publishedArtifactAnswers');
const { homeTeamName } = require('./tenantAccess');

/**
 * Product patch: who an artifact is shared with (docs/develop/head/artifacts.md, "The artifacts page").
 *
 * An artifact is private to the person it was published for until they share it with chosen people of the installation or with
 * everyone in it. The head never writes the share: it asks the artifacts service, the one writer, as the signed-in person (the
 * service's bearer and their signed identity), and the service refuses anyone but the owner. This module adds what the service
 * cannot know, which is who the installation's people are: the ids a share names must be real accounts of this head, and the people
 * the owner can pick from are the ones whose role shows the Artifacts section (a person who cannot open the list gains nothing from
 * being named).
 *
 * Every function answers `{ status, body }` like the answers module. Another person's artifact is "not found"; one that is only
 * shared with the caller is a 403 `ARTIFACT_READ_ONLY`, since they already see it.
 */

const USER_ID = /^[A-Za-z0-9._:-]{1,64}$/;
/** The head's built-in role of a guest from outside the installation (`guestRole.js`). */
const GUEST_ROLE = 'GUEST';
const MAX_PEOPLE = 50;
const SEARCH_MIN = 2;
const SEARCH_MAX = 64;
const RESULTS_MAX = 10;

const NOT_FOUND = { status: 404, body: { code: 'ARTIFACT_NOT_FOUND' } };
const invalid = (code) => ({ status: 400, body: { code } });

const idOf = (user) => String(user?.id ?? user?._id ?? '');

/** A person as the dialog shows them: never more than an id, a name and an address. */
const personOf = (found) => ({
  id: String(found.id ?? found._id),
  name: String(found.name || found.username || found.email || ''),
  email: String(found.email ?? ''),
});

/** A person as the dialog shows them, with whether they are a guest from outside (a guest is shown as one, and is shared with only by its own inviter). */
const personWithRole = (found) => ({
  ...personOf(found),
  ...(found.role === GUEST_ROLE ? { guest: true } : {}),
});

/** The accounts of this head among `ids`, as `[{ id, name, email, guest? }]`. A value that is not an account id finds nothing. */
async function peopleByIds(ids, { findUsers }) {
  if (ids.length === 0) {
    return [];
  }
  try {
    const found = await findUsers({ _id: { $in: ids } }, 'name username email role');
    return found.map(personWithRole);
  } catch {
    return [];
  }
}

/** The artifact `slug` when `user` is its owner, else the answer to give: not found, or read only for a reader. */
async function ownedArtifact(slug, user) {
  const manifest = SLUG.test(slug) ? await readManifest(slug, user) : null;
  if (manifest == null) {
    return { refused: NOT_FOUND };
  }
  return manifest.role === 'owner' ? { manifest } : { refused: READ_ONLY };
}

/** The open teams among `ids`, named: the installation's own by the name the tenant file gives it. */
async function teamsByIds(ids, user, { findTeam }) {
  const teams = await Promise.all(ids.map((id) => findTeam(id)));
  return teams.filter(Boolean).map((team) => ({
    id: String(team._id),
    name: team.kind === 'home' ? homeTeamName(user.tenantId) : (team.name ?? ''),
  }));
}

/** `{ everyone, people, teams? }`: who the owner has shared `slug` with, by name. */
async function getShare(slug, user, { findUsers, findTeam }) {
  const { manifest, refused } = await ownedArtifact(slug, user);
  if (refused) {
    return refused;
  }
  const people = await peopleByIds(manifest.share.users, { findUsers });
  const { everyone, teams } = manifest.share;
  return {
    status: 200,
    body: {
      everyone,
      people,
      ...(teams && { teams: await teamsByIds(teams, user, { findTeam }) }),
      ...publicLinkOf(manifest),
    },
  };
}

/** Where the public view-only link of `manifest` opens on this origin, or `null` while it is off. */
const publicPathOf = (manifest) =>
  typeof manifest.publicToken === 'string'
    ? `/api/artifacts/public/${manifest.slug}/${manifest.publicToken}/`
    : null;

/** The link as the dialog says it: its address, when it stops opening, and when the artifact itself goes. */
const publicLinkOf = (manifest) =>
  manifest == null || publicPathOf(manifest) == null
    ? { publicPath: null }
    : {
        publicPath: publicPathOf(manifest),
        publicExpiresAt: manifest.publicExpiresAt ?? null,
        artifactExpiresAt: manifest.expiresAt ?? null,
      };

/**
 * Turns the public link of `slug` on or off (`enabled`, the one field read from the body). The service mints and removes the secret as
 * the signed-in person and refuses anyone but the owner; the answer is the link as `getShare` says it.
 */
async function setPublicLink(slug, body, user) {
  const { refused } = await ownedArtifact(slug, user);
  if (refused) {
    return refused;
  }
  const { enabled, expires } = body ?? {};
  if (typeof enabled !== 'boolean' || (expires !== undefined && typeof expires !== 'boolean')) {
    return invalid('INVALID_PUBLIC');
  }
  const result = await callService(
    slug,
    'public',
    { enabled, ...(expires !== undefined && { expires }) },
    user,
  );
  if (result.status < 200 || result.status >= 300) {
    return refusal(result);
  }
  const manifest = await readManifest(slug, user);
  return manifest == null ? NOT_FOUND : { status: 200, body: publicLinkOf(manifest) };
}

/**
 * Deletes `slug` for good. The service does it as the signed-in person and refuses anyone but the owner; another person's
 * artifact is "not found" and one only shared with the caller a 403, as for every owner-only call. Answers `{ closed: true }`.
 */
async function closeArtifact(slug, user) {
  const { refused } = await ownedArtifact(slug, user);
  if (refused) {
    return refused;
  }
  const result = await callService(slug, 'close', {}, user);
  if (result.status < 200 || result.status >= 300) {
    return refusal(result);
  }
  return { status: 200, body: { closed: true } };
}

/** A team's id, as a manifest names it. */
const TEAM_ID = /^[0-9a-f]{24}$/;

/**
 * Replaces the share of `slug` with `{ everyone, users, teams? }` from the body (nothing else in it is read; `teams` names those that
 * keep it, which the service holds to the ones it has), and answers the new share as
 * `getShare` does. The owner is never in the list, an id that is not an account of this head is a 400, and the service has the
 * last word on who may do this at all.
 */
async function shareArtifact(
  slug,
  body,
  user,
  { findUsers, findTeam, claimGuests = async () => false },
) {
  const { refused } = await ownedArtifact(slug, user);
  if (refused) {
    return refused;
  }
  const everyone = body?.everyone ?? false;
  const asked = body?.users ?? [];
  if (typeof everyone !== 'boolean' || !Array.isArray(asked) || asked.length > MAX_PEOPLE) {
    return invalid('INVALID_SHARE');
  }
  if (!asked.every((id) => typeof id === 'string' && USER_ID.test(id))) {
    return invalid('INVALID_SHARE');
  }
  const keeps = body?.teams;
  if (
    keeps !== undefined &&
    !(Array.isArray(keeps) && keeps.every((id) => typeof id === 'string' && TEAM_ID.test(id)))
  ) {
    return invalid('INVALID_SHARE');
  }
  const users = [...new Set(asked)].filter((id) => id !== idOf(user));
  const people = await peopleByIds(users, { findUsers });
  if (people.length !== users.length) {
    return invalid('UNKNOWN_PERSON');
  }
  /* A guest is named only by the person who invited it, and only while it is active: nobody shares with another person's guest. */
  const guests = people.filter((person) => person.guest === true).map((person) => person.id);
  if (
    guests.length > 0 &&
    !(await claimGuests({ inviter: user, ids: guests, kind: 'artifacts' }))
  ) {
    return invalid('UNKNOWN_PERSON');
  }
  const result = await callService(
    slug,
    'share',
    { everyone, users, ...(keeps !== undefined && { teams: keeps }) },
    user,
  );
  if (result.status < 200 || result.status >= 300) {
    return refusal(result);
  }
  /* The teams that keep it are named as `getShare` does. */
  const after = await readManifest(slug, user);
  const teams = after?.share?.teams;
  return {
    status: 200,
    body: {
      everyone,
      people,
      ...(teams && { teams: await teamsByIds(teams, user, { findTeam }) }),
      ...publicLinkOf(after),
    },
  };
}

/**
 * The people of this head whose name or address contains `query`, for the owner of `slug` to pick from: not themselves, and only
 * those whose role shows the Artifacts section, and never a guest (a guest is shared with from the person's own list of guests). At most ten;
 * nothing for a query shorter than two characters.
 */
async function searchPeople(slug, query, user, { searchPrincipals, canSee, userType, findUsers }) {
  const { refused } = await ownedArtifact(slug, user);
  if (refused) {
    return refused;
  }
  const text = typeof query === 'string' ? query.trim().slice(0, SEARCH_MAX) : '';
  if (text.length < SEARCH_MIN) {
    return { status: 200, body: { people: [] } };
  }
  const found = await searchPrincipals(text, RESULTS_MAX, [userType]);
  const guestIds = new Set(
    (
      await peopleByIds(
        found.map((person) => String(person.id)),
        { findUsers },
      )
    )
      .filter((person) => person.guest === true)
      .map((person) => person.id),
  );
  const people = found
    .filter(
      (person) =>
        String(person.id) !== idOf(user) &&
        !guestIds.has(String(person.id)) &&
        canSee(person, 'artifacts'),
    )
    .map(personOf);
  return { status: 200, body: { people } };
}

module.exports = { getShare, shareArtifact, setPublicLink, closeArtifact, searchPeople };
