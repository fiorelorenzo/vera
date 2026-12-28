/**
 * TENANT-ONLY (LOR-1704). The connectors a scheduled run goes without because their server did not answer (the fire's preflight,
 * `schedules/mcp.ts`, says which in the verified trigger). Their tools stay where the model looks for them, loaded or behind `tool_search`, and
 * say so; a call connects nowhere and answers the same sentence.
 */
const { tool: toolFn } = require('@librechat/agents/langchain/tools');
const { Constants, normalizeServerName } = require('librechat-data-provider');

const NO_ARGUMENTS = { type: 'object', properties: {} };

/**
 * The definitions of the selected tools of one server that does not answer, as its catalog would list them, remembered on the request for a
 * call that names one.
 *
 * @param {object} req
 * @param {string} serverName
 * @param {string | undefined} title what the connector is shown under
 * @param {string[]} selected the tool keys the agent holds
 */
function unansweredDefinitions(req, serverName, title, selected) {
  const suffix = `${Constants.mcp_delimiter}${normalizeServerName(serverName)}`;
  const sentence = `${title || serverName} does not answer now: this tool cannot be used in this run.`;
  req.unansweredMcpTools ??= new Map();
  const own = selected.filter(
    (key) => key.endsWith(suffix) && !key.startsWith(Constants.mcp_server),
  );
  const names = own.filter((key) => !key.startsWith(Constants.mcp_all));
  /** A selection of all its tools names none of them: one stands for the lot. */
  if (names.length < own.length) {
    names.push(`unavailable${suffix}`);
  }
  return Object.fromEntries(
    names.map((key) => {
      req.unansweredMcpTools.set(key, sentence);
      return [
        key,
        {
          type: 'function',
          function: { name: key, description: sentence, parameters: NO_ARGUMENTS },
        },
      ];
    }),
  );
}

/** The names among `toolNames` that are such a tool, and a tool for each that answers the sentence; the rest are loaded as ever. */
function answerUnanswered(req, toolNames) {
  const known = req.unansweredMcpTools;
  if (!known) {
    return { tools: [], rest: toolNames };
  }
  const tools = toolNames
    .filter((name) => known.has(name))
    .map((name) =>
      toolFn(async () => known.get(name), {
        name,
        description: known.get(name),
        schema: NO_ARGUMENTS,
      }),
    );
  return { tools, rest: toolNames.filter((name) => !known.has(name)) };
}

/** What the model is told of them. The first line of its answer is what the run's notification shows. */
const unansweredContext = (names) =>
  `These connectors do not answer now: ${names.join(', ')}. Their tools cannot be used in this run. If the task needed one of them, say in the first line of your answer which one did not answer and what is therefore missing, and never answer that there is nothing to report when what you could not read was part of the task. If the task sends, publishes or changes anything that depends on what you could not read, do not do it; say so instead. Otherwise do not mention them.`;

/**
 * The calls a run denies before any rule asks about them (`createUnansweredCallHook`). The map is the one `unansweredDefinitions` fills,
 * made here for a run that goes without a connector, since a child's tools are loaded after the run is built.
 */
function unansweredCalls(req) {
  if (!req?._scheduleUnanswered?.length) {
    return undefined;
  }
  return (req.unansweredMcpTools ??= new Map());
}

module.exports = { unansweredDefinitions, answerUnanswered, unansweredContext, unansweredCalls };
