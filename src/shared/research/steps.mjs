// The one step of a bounded research loop, shared by the web research (`services/websearch/research.mjs`) and the code readers
// (`services/code-reader/research.mjs`). A model is asked in words, never with a forced tool call (a Claude plan's model answers one with a
// 400), its answer is JSON found in the text (or the text itself) and CODE parses and checks it; an answer that does not parse or does not
// have the shape is sent back once with the reason. What a run may still spend is the caller's: `exhausted` names the cap that forbids
// another call, `timeoutFor` says how long the call may take.

export const MIN_STEP_MS = 5_000;

/**
 * What a call whose price nobody could say counts as against a limit of money, per token: the list price of the dearest models, so
 * that an unknown price never makes a limit looser.
 */
const UNPRICED_USD = Object.freeze({ input: 15e-6, output: 75e-6 });
export const unpricedUsd = (usage) => (usage?.inputTokens ?? 0) * UNPRICED_USD.input + (usage?.outputTokens ?? 0) * UNPRICED_USD.output;

/** A model answer the step cannot use (no object, the wrong shape, cut at the output limit); `truncated` says it ran out of room, which a shorter ask can fix. */
export class Unusable extends Error {
  constructor(message, truncated = false) {
    super(message);
    this.truncated = truncated;
  }
}

/** A stop of a loop that is a cap or a failure, not an answer: `kind` is what the report names. */
export class Stop extends Error {
  constructor(kind, message = kind) {
    super(message);
    this.kind = kind;
  }
}

export const textOf = (content) => content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
export const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
export const clip = (text, chars) => (text.length > chars ? `${text.slice(0, chars)}...` : text);

/** The balanced `{...}` that starts at `start` of `src` (string-aware), or null when it is not closed. */
export function balancedObjectAt(src, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < src.length; i += 1) {
    const c = src[i];
    if (inString) {
      if (c === "\\") i += 1;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth += 1;
    else if (c === "}" && (depth -= 1) === 0) return src.slice(start, i + 1);
  }
  return null;
}

/**
 * The answer of a JSON step as an object: the first balanced top-level `{...}` of the text that parses as JSON, whatever prose or code fence surrounds it. What the object
 * holds is not judged here (`parse` of the step does that); text with no such object is refused.
 */
export function parseJsonAnswer(text) {
  const src = String(text);
  for (let start = src.indexOf("{"); start !== -1; start = src.indexOf("{", start + 1)) {
    const raw = balancedObjectAt(src, start);
    if (raw === null) continue;
    try {
      return JSON.parse(raw);
    } catch {
      // balanced but not JSON: the next `{` may start the real one
    }
  }
  throw new Unusable("the answer holds no JSON object", src.includes("{"));
}

/**
 * @param {object} deps
 * @param {(request: { system: string, messages: object[], maxTokens: number, timeoutMs: number }) => Promise<{ content: object[], stopReason: string | null }>} deps.complete - one model call.
 * @param {(out: object) => void} deps.spend - counts what a call used.
 * @param {() => string | null} deps.exhausted - the cap that forbids another call, or null.
 * @param {(final: boolean) => number} deps.timeoutFor - how long this call may take; under `MIN_STEP_MS` it is not made. `final` is the report's call.
 * @returns {(step: object, request: { system: string, user: string, maxTokens: number, final?: boolean, retryCut?: boolean }) => Promise<object>}
 *   A step is `{ name, format, rules, parse, salvage? }`, or `{ name, text: true, rules, parse }` for an answer that is the text itself. What it returns is what
 *   `parse` returned (`salvaged: true` when it is only the part that survived a cut; `cut: true` for a text step's answer cut at the output limit). It throws a
 *   `Stop` naming the cap that forbids a call, an `Unusable` when two answers were no use, or the error the model call itself failed with.
 */
export function createAsk({ complete, spend, exhausted, timeoutFor }) {
  return async function ask(step, { system, user, maxTokens, final = false, retryCut = true }) {
    const how = step.text ? step.rules : `Answer with a JSON object of this shape (any text around it is ignored): ${step.format}\n${step.rules}`;
    let messages = [{ role: "user", content: `${user}\n\n${how}` }];
    for (let attempt = 1; ; attempt += 1) {
      const over = exhausted();
      if (over) throw new Stop(over);
      const timeoutMs = timeoutFor(final);
      if (timeoutMs < MIN_STEP_MS) throw new Stop("time");
      const out = await complete({ system, messages, maxTokens, timeoutMs });
      spend(out);
      const text = textOf(out.content);
      const cut = out.stopReason === "max_tokens";
      try {
        if (step.text) return { text: step.parse(text), cut };
        let failure;
        try {
          return step.parse(parseJsonAnswer(text));
        } catch (error) {
          failure = error;
        }
        const saved = step.salvage?.(text);
        if (saved) return { ...step.parse(saved), salvaged: true };
        throw cut ? new Unusable(`the answer was cut at the model's output limit (${failure.message})`, true) : failure;
      } catch (error) {
        const truncated = error.truncated === true || cut;
        if (attempt >= 2 || (truncated && !retryCut)) throw new Unusable(`the model's answer for ${step.name} was not usable: ${error.message}`, truncated);
        messages = [...messages, { role: "assistant", content: text || "(empty)" }, { role: "user", content: `That answer cannot be used: ${error.message}. Answer again${truncated ? ", much shorter" : ""}. ${how}` }];
      }
    }
  };
}
