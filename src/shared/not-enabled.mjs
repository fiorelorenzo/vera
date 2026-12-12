/**
 * What a feature's module answers instead of throwing when the installation has not turned it on, and what a caller MUST check for before trusting a result's own fields: a tenant with no
 * browser gets a readable "this installation has no browser" from the same code path as a tenant with one, not a crash a chat surface has to translate.
 *
 * @typedef {Object} NotEnabled
 * @property {false} enabled
 * @property {string} reason - one line: why, in terms the reader (an operator, a chat surface) can act on.
 */

/**
 * @param {string} reason
 * @returns {NotEnabled}
 */
export function notEnabled(reason) {
  return { enabled: false, reason };
}
