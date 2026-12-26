// What may be opened outside Vera (`features.outside`, docs/develop/outside-doors.md): the levels of a function, each holding the ones before it.
// `write` creates and changes what is the person's; `send` is what reaches another person and cannot be taken back, so turning on write never
// turns on send. A function whose level is not set is "as today": each paired machine keeps what it had, and nothing else receives it. Once
// set it is never unset again (`src/services/settings/outside.mjs`).
//
// Pure: no I/O, no import of the tenant schema (the schema imports this file for the names).

export const LEVELS = Object.freeze(["closed", "read", "write", "send"]);

/** The levels of a function with nothing to send: memory, skills, projects. */
export const KEPT_LEVELS = Object.freeze(LEVELS.filter((level) => level !== "send"));

/** A voice is asked or not. */
export const VOICE_LEVELS = Object.freeze(["closed", "open"]);

/** The installation's functions that are not a connector or a voice, as keys of the `outside:` block. `personalConnectors` is every connector a person added. */
export const OUTSIDE_FUNCTIONS = Object.freeze(["memory", "skills", "projects", "personalConnectors"]);

/** The longest an app or a program key may be let in for, in days. */
export const MAX_OUTSIDE_DAYS = 90;
