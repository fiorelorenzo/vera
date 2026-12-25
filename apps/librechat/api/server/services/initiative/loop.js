/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("Initiative").
 *
 * The tool loop both halves of a round run: the model is called with a list of tools the code built, until one of them ends
 * the run or a limit does.
 */
const { HumanMessage, SystemMessage, ToolMessage } = require('@langchain/core/messages');

/**
 * @param {object} run
 * @param {(messages: object[], signal: AbortSignal) => Promise<{ message: object, used: number }>} run.call one call of the model
 * @param {string} run.system
 * @param {string} [run.data] what the model is to look at, as a message of its own and never part of the instructions
 * @param {(name: string, args: object) => Promise<string | { done: unknown }>} run.answer a tool's answer, or what ends the run
 * @param {number} run.maxSteps
 * @param {number} run.maxTokens
 * @param {number} [run.maxCalls] the most tool calls of the whole run
 * @param {string[]} [run.last] the tools that end the run, taken even when the tokens are spent
 * @param {AbortSignal} run.signal
 * @returns {Promise<{ ended: 'done' | 'steps' | 'tokens' | 'time' | 'calls' | 'silent', value?: unknown }>} `silent`: the model stopped
 * calling tools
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
  signal,
}) {
  const messages = [new SystemMessage(system), new HumanMessage(data ?? 'Start.')];
  let tokens = 0;
  let made = 0;
  for (let step = 0; step < maxSteps; step += 1) {
    if (tokens >= maxTokens) {
      return { ended: 'tokens' };
    }
    if (signal.aborted) {
      return { ended: 'time' };
    }
    let reply;
    try {
      reply = await call(messages, signal);
    } catch (error) {
      /** The round's time cuts a call short: that is the time running out, not a failure. */
      if (signal.aborted) {
        return { ended: 'time' };
      }
      throw error;
    }
    const { message, used } = reply;
    tokens += used;
    const calls = message.tool_calls ?? [];
    if (calls.length === 0) {
      return { ended: 'silent' };
    }
    messages.push(message);
    /** One reply may carry any number of calls, so the limits are looked at before each. */
    for (const { id, name, args } of calls) {
      if (signal.aborted) {
        return { ended: 'time' };
      }
      if (tokens >= maxTokens && !last.includes(name)) {
        return { ended: 'tokens' };
      }
      made += 1;
      if (made > maxCalls) {
        return { ended: 'calls' };
      }
      const result = await answer(name, args);
      if (typeof result !== 'string') {
        return { ended: 'done', value: result.done };
      }
      messages.push(new ToolMessage({ content: result, tool_call_id: id, name }));
    }
  }
  return { ended: 'steps' };
}

module.exports = { runLoop };
