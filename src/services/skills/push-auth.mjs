// The token the skills service pushes and pulls with: the typed credential `skills.tokenRef` names (a fine-grained GitHub token for the one skills repository, Contents read and write),
// which the owner creates once and types in Settings; the service is given its own copy of the file (`src/install/service-spec.mjs`) and reads it at each ask, so a rotated token is the
// next call's token. The result is the `auth` the store asks before each git call that talks to the remote (`store.mjs`): a token, null (the box's own git credentials), or a throw whose first
// line is shown first in the error and in the `skills` row of `doctor`.

/** What the store's credential helper can carry: printable ASCII, no space. */
const TOKEN_SHAPE = /^[\x21-\x7e]+$/;

/**
 * @param {{ ref?: string|null, read: (ref: string) => string }} options
 *   `read` is the tenant's credential reader (it throws, naming the file, when the value is missing or empty).
 * @returns {(() => Promise<string|null>)|null} null when `skills.tokenRef` is not set, so the store runs with the box's own git credentials.
 */
export function createSkillsPushAuth({ ref = null, read }) {
  if (!ref) return null;
  return async () => {
    let token;
    try {
      token = read(ref);
    } catch {
      throw new Error(`the credential ${ref} that skills.tokenRef names holds no value: type the skills repository's GitHub token in Settings`);
    }
    if (!TOKEN_SHAPE.test(token)) throw new Error(`the credential ${ref} is not a GitHub token (it has a space or an unreadable character)`);
    return token;
  };
}
