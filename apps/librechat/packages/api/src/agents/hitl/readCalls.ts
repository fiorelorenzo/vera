import type { HookCallback } from '@librechat/agents';
import type {
  TToolApprovalPolicy,
  TToolApprovalReadCall,
  TToolApprovalReadCallCondition,
} from 'librechat-data-provider';

/** Longest argument value a rule reads: a longer one is not a call anybody listed as a read. */
const MAX_VALUE_LENGTH = 4096;
/** Longest value the card's reason quotes back. */
const MAX_QUOTED_LENGTH = 120;

const anchored = new Map<string, RegExp | null>();

/**
 * The regular expression of a `pattern` condition, or `null` when it is not one this check honours:
 * it must start with `^` and end with an unescaped `$`, and compile. The body is wrapped whole, so a
 * top-level alternation (`^a|b$`) cannot leave one side unanchored.
 */
function anchoredRegex(pattern: string): RegExp | null {
  const cached = anchored.get(pattern);
  if (cached !== undefined) {
    return cached;
  }
  let regex: RegExp | null = null;
  if (pattern.length >= 2 && pattern.startsWith('^') && pattern.endsWith('$')) {
    const body = pattern.slice(1, -1);
    const trailing = body.length - body.replace(/\\+$/, '').length;
    if (trailing % 2 === 0) {
      try {
        regex = new RegExp(`^(?:${body})$`);
      } catch {
        regex = null;
      }
    }
  }
  anchored.set(pattern, regex);
  return regex;
}

function conditionHolds(
  condition: TToolApprovalReadCallCondition,
  input: Record<string, unknown>,
): boolean {
  if (!Object.prototype.hasOwnProperty.call(input, condition.argument)) {
    return false;
  }
  const value = input[condition.argument];
  if (typeof value !== 'string' || value.length > MAX_VALUE_LENGTH) {
    return false;
  }
  if (condition.oneOf != null && condition.pattern == null) {
    return condition.oneOf.includes(value);
  }
  if (condition.pattern != null && condition.oneOf == null) {
    return anchoredRegex(condition.pattern)?.test(value) === true;
  }
  return false;
}

/** The rules a policy holds for one runtime tool name, `<tool>_mcp_<server>`. */
export function readCallRules(
  policy: TToolApprovalPolicy | undefined,
  toolName: string,
): TToolApprovalReadCall[] {
  return policy?.readCalls?.filter((rule) => rule.tool === toolName) ?? [];
}

/** Whether a call of this tool can be a read or a write by its arguments, so its approval cannot be decided by name. */
export function hasReadCallRules(
  policy: TToolApprovalPolicy | undefined,
  toolName: string,
): boolean {
  return policy?.readCalls?.some((rule) => rule.tool === toolName) === true;
}

/**
 * Whether the arguments of one call satisfy at least one rule. Anything that is not a plain object of
 * arguments, or does not hold a condition's argument as a short string, is not a read.
 */
export function isReadCall(rules: readonly TToolApprovalReadCall[], toolInput: unknown): boolean {
  if (toolInput == null || typeof toolInput !== 'object' || Array.isArray(toolInput)) {
    return false;
  }
  const input = toolInput as Record<string, unknown>;
  return rules.some((rule) => rule.when.every((condition) => conditionHolds(condition, input)));
}

function quoted(value: unknown): string {
  if (typeof value !== 'string') {
    return 'missing';
  }
  return JSON.stringify(
    value.length > MAX_QUOTED_LENGTH ? `${value.slice(0, MAX_QUOTED_LENGTH)}...` : value,
  );
}

/** The sentence the model is told when a call of a read-by-arguments tool is not one of its reads. */
function askReason(
  toolName: string,
  rules: readonly TToolApprovalReadCall[],
  toolInput: unknown,
): string {
  const input =
    toolInput != null && typeof toolInput === 'object' && !Array.isArray(toolInput)
      ? (toolInput as Record<string, unknown>)
      : {};
  const names = [...new Set(rules.flatMap((rule) => rule.when.map((c) => c.argument)))];
  const seen = names
    .map(
      (name) =>
        `${name}: ${Object.prototype.hasOwnProperty.call(input, name) ? quoted(input[name]) : 'missing'}`,
    )
    .join(', ');
  return (
    `\`${toolName}\` only runs without approval for the reads this tenant listed, and this call is not one of them (${seen}), ` +
    'so it is treated as a write. It has not happened yet: approve to let it through, edit the arguments first if they are almost right, ' +
    'or reject to stop it.'
  );
}

/**
 * The `PreToolUse` hook that makes a call of a read-by-arguments tool ask unless it is one of the
 * policy's reads. The renderer allows the tool by name; this hook can only tighten that allowance, so
 * a call it does not recognise pauses for approval, and a policy with no rules for the tool is left to
 * the static lists. The policy is read per call, so aliases discovered mid-run apply.
 */
export function createReadCallsHook(
  getPolicy: () => TToolApprovalPolicy | undefined,
): HookCallback<'PreToolUse'> {
  return async (input) => {
    const rules = readCallRules(getPolicy(), input.toolName);
    if (rules.length === 0 || isReadCall(rules, input.toolInput)) {
      return {};
    }
    return { decision: 'ask', reason: askReason(input.toolName, rules, input.toolInput) };
  };
}
