/** TENANT-ONLY. A refusal of a tool of `/mcp` that the app is told in words; never an upstream's own. */
class Problem extends Error {}

const MAYBE_DONE =
  'It may or may not have been done: look before you try again, so that it is not done twice.';

/** A write that was sent and whose answer never came, or could not be read. */
const maybeDone = (cause) => Object.assign(new Problem(MAYBE_DONE), { maybeDone: true, cause });

module.exports = { Problem, MAYBE_DONE, maybeDone };
