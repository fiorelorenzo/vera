/**
 * Downloads the in-memory MongoDB binary once, before jest forks its workers, for the workspaces whose specs start one. Without it every worker of
 * a machine with an empty cache (a hosted runner, each time) downloads the same archive, and the losers of the race fail their whole suite on the lock
 * file or on a rename. `packages/data-schemas` has upstream's own copy of this. A failure here is left to the first spec that needs the binary.
 */
module.exports = async () => {
  try {
    await require('mongodb-memory-server-core').MongoBinary.getPath({});
  } catch (error) {
    console.warn('[jest] could not fetch the in-memory MongoDB binary first:', error?.message);
  }
};
