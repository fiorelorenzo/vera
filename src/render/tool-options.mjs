// A voice's `tool_options` as the head reads them: the tools it loads on demand, and where the `intent` parameter goes.
// `describeIntent: true` puts it on every tool (the head's `*` wildcard); `deferred` puts it only on the deferred tools, by key, so the
// eager set, which is priced against the ceiling, carries no `intent` parameter and costs what it does with `false`.

/**
 * @param {{ describeIntent?: boolean | "deferred" }} voice
 * @param {string[]} mounted every tool key the voice mounts
 * @param {string[]} eager the keys whose schema arrives loaded
 */
export function buildToolOptions(voice, mounted, eager) {
  const describe = voice.describeIntent === "deferred" ? { describe_intent: true } : {};
  return {
    ...Object.fromEntries(mounted.filter((t) => !eager.includes(t)).map((t) => [t, { defer_loading: true, ...describe }])),
    ...(voice.describeIntent === true ? { "*": { describe_intent: true } } : {}),
  };
}
