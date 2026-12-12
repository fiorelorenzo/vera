const { User } = require('~/db/models');

/**
 * TENANT-ONLY. Never goes upstream: see docs/head/machines.md ("The People view reads", LOR-932).
 *
 * How a person is shown next to a record of theirs (a machine, a row of the People list): their address, their name and a picture,
 * from the head's `User` model. The picture is passed on only when it is one the page can draw without reaching a third party's
 * address: an `https://` address or a path of the head's own `/images/`; anything else (a `data:` or `javascript:` URL, a bare
 * string, a non-string) is `null`.
 */

const AVATAR_PREFIXES = ['https://', '/images/'];
const MAX_AVATAR_CHARS = 2048;

/** @param {unknown} value @returns {string | null} */
function avatarOf(value) {
  if (typeof value !== 'string' || value.length > MAX_AVATAR_CHARS) {
    return null;
  }
  return AVATAR_PREFIXES.some((prefix) => value.startsWith(prefix)) ? value : null;
}

/** `{ email, name, avatar }` of a `User` row, the one shape every People endpoint answers. */
const personOf = (user) => ({
  email: user.email,
  name: typeof user.name === 'string' && user.name !== '' ? user.name : null,
  avatar: avatarOf(user.avatar),
});

/**
 * The people with these user ids, as `Map<id string, { email, name, avatar }>`; an id that is no user is not in the map.
 * @param {string[]} ids
 */
async function ownersOf(ids) {
  const owners = new Map();
  if (ids.length === 0) {
    return owners;
  }
  const users = await User.find({ _id: { $in: ids } })
    .select('email name avatar')
    .lean();
  for (const user of users) {
    if (typeof user.email === 'string' && user.email !== '') {
      owners.set(String(user._id), personOf(user));
    }
  }
  return owners;
}

module.exports = { avatarOf, personOf, ownersOf };
