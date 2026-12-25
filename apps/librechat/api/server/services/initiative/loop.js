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
 * @param {(name: string, args: object) => Promise<string | { done: unknown }>} run.answer a tool's answer, or what ends the run
 * @param {number} run.maxSteps
 * @param {number} run.maxTokens
 * @param {AbortSignal} run.signal
 * @returns {Promise<{ ended: 'done' | 'steps' | 'tokens' | 'time' | 'silent', value?: unknown }>} `silent`: the model stopped
 * calling tools
 */
async function runLoop({ call, system, answer, maxSteps, maxTokens, signal }) {
  const messages = [new SystemMessage(system), new HumanMessage('Start.')];
  let tokens = 0;
  for (let step = 0; step < maxSteps; step += 1) {
    if (tokens >= maxTokens) {
      return { ended: 'tokens' };
    }
    if (signal.aborted) {
      return { ended: 'time' };
    }
    const { message, used } = await call(messages, signal);
    tokens += used;
    const calls = message.tool_calls ?? [];
    if (calls.length === 0) {
      return { ended: 'silent' };
    }
    messages.push(message);
    for (const { id, name, args } of calls) {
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
