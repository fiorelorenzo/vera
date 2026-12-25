/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Initiative").
 *
 * The tool loop both halves of a round run: the model is called with a list of tools the code built, until one of them ends
 * the run or a limit does.
 */
const { HumanMessage, SystemMessage, ToolMessage } = require('@langchain/core/messages');

/**
 * @param {object} run
 * @param {(messages: object[], signal: AbortSignal, closing?: boolean) => Promise<{ message: object, used: number }>} run.call one
 * call of the model; `closing`: the last one, to be given the `last` tools alone
 * @param {string} run.system
 * @param {string} [run.data] what the model is to look at, as a message of its own and never part of the instructions
 * @param {(name: string, args: object, closing: boolean) => Promise<string | { done: unknown }>} run.answer a tool's answer, or
 * what ends the run
 * @param {number} run.maxSteps
 * @param {number} run.maxTokens
 * @param {number} [run.maxCalls] the most tool calls of the whole run
 * @param {string[]} [run.last] the tools that end the run. When a limit is near, one more call is made with these alone, so what
 * was found is not lost
 * @param {number} [run.closeAfterMs] the time after which the run is brought to its end
 * @param {AbortSignal} run.signal
 * @returns {Promise<{ ended: 'done' | 'steps' | 'tokens' | 'time' | 'calls' | 'silent', value?: unknown,
 *   limit?: 'steps' | 'tokens' | 'time' | 'calls' }>} `limit`: what brought a run that ended to its last call. `silent`: the
 * model stopped calling tools
 */
async function runLoop({
  call,
  system,
  data,
  answer,
  maxSteps,
  maxTokens,
  maxCalls = Infinity,
  last = [],
  closeAfterMs = Infinity,
  signal,
}) {
  const messages = [new SystemMessage(system), new HumanMessage(data ?? 'Start.')];
  const started = Date.now();
  let tokens = 0;
  let spent = 0;
  let made = 0;
  let limit = null;
  for (let step = 0; step < maxSteps; step += 1) {
    if (signal.aborted) {
      return { ended: 'time' };
    }
    /** A call costs about what the one before did: the last is made while there is still room for it. */
    if (limit == null && tokens + 2 * spent > maxTokens) {
      limit = 'tokens';
    } else if (limit == null && step > 0 && step >= maxSteps - 1) {
      limit = 'steps';
    } else if (limit == null && Date.now() - started >= closeAfterMs) {
      limit = 'time';
    }
    const closing = limit != null && last.length > 0;
    if (limit != null && !closing) {
      return { ended: limit };
    }
    if (closing) {
      messages.push(
        new HumanMessage(
          `This run is at its limit. Call ${last.join(' or ')} now, with what you have found.`,
        ),
      );
    }
    let reply;
    try {
      reply = await call(messages, signal, closing);
    } catch (error) {
      /** The round's time cuts a call short: that is the time running out, not a failure. */
      if (signal.aborted) {
        return { ended: 'time' };
      }
      throw error;
    }
    const { message, used } = reply;
    spent = used;
    tokens += used;
    const calls = message.tool_calls ?? [];
    if (calls.length === 0) {
      return { ended: closing ? limit : 'silent' };
    }
    messages.push(message);
    /** One reply may carry any number of calls, so the limits are looked at before each. */
    for (const { id, name, args } of calls) {
      if (signal.aborted) {
        return { ended: 'time' };
      }
      const ends = last.includes(name);
      if (!ends && !closing && made >= maxCalls) {
        limit ??= 'calls';
      }
      let result;
      if (!ends && (closing || limit === 'calls')) {
        result = 'error: the limit is reached, this was not run';
      } else {
        made += 1;
        result = await answer(name, args, closing);
      }
      if (typeof result !== 'string') {
        return { ended: 'done', value: result.done, ...(limit ? { limit } : {}) };
      }
      messages.push(new ToolMessage({ content: result, tool_call_id: id, name }));
    }
    if (closing) {
      return { ended: limit };
    }
  }
  return { ended: limit ?? 'steps' };
}

module.exports = { runLoop };
