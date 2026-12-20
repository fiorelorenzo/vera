/**
 * TENANT-ONLY. Never goes upstream.
 *
 * What an account's earlier credentials made, retired in the order `config/reset-password.js` does it. The one sequence behind a password
 * that replaces another (`config/oidc-accounts.js`, the sync account and the accounts converted to company sign-in) and behind an
 * administrator ending a person's access (`tenantEndAccess.js`): passkeys and refresh sessions first (they could mint tokens after the
 * stamp), then the cutoff re-dated (a bearer issued before it is refused), then the cached document evicted. The credential change is
 * already written, so every step runs and the first failure is raised afterwards.
 */
const { restampRetirementCutoff } = require('@librechat/api');

/**
 * @param {{ Session: any, Passkey: any, methods: any }} deps
 * @param {string} userId
 * @param {Date} stampedAt the `credentialsChangedAt` the credential write carried
 */
async function retireCredentials({ Session, Passkey, methods }, userId, stampedAt) {
  let failure;
  for (const step of [
    () => Passkey.deleteMany({ user: userId }),
    () => Session.deleteMany({ user: userId }),
    () =>
      restampRetirementCutoff('credentialsChangedAt', userId, stampedAt, (cutoff, expectedState) =>
        methods.updateUser(userId, cutoff, expectedState, { preserveExpiresAt: true }),
      ),
    () => methods.awaitAuthUserDocEviction(userId),
  ]) {
    try {
      await step();
    } catch (err) {
      failure ??= err;
    }
  }
  if (failure) {
    throw failure;
  }
}

module.exports = { retireCredentials };
