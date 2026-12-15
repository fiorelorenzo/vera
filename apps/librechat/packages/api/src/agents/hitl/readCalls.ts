import { RE2JS } from 're2js';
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

const compiled = new Map<string, RE2JS | null>();

interface GroupScan {
  hasAlternation: boolean;
  hasGroup: boolean;
}

/**
 * Why a `pattern` is not one this check honours, or `null` when it is. It starts with `^` and ends with an unescaped `$`, and
 * stays in the subset that cannot backtrack without end: no backreference, only `(...)` and `(?:...)` groups, no group followed by
 * `+`, `*` or `{`, and no group that holds an alternation or another group followed by `?`. Kept in step with
 * `anchoredPatternProblem` in the product's `src/tenant/tenant.mjs`, which refuses the same patterns when the tenant file loads.
 */
export function readCallPatternProblem(pattern: string): string | null {
  if (pattern.length < 2 || !pattern.startsWith('^') || !pattern.endsWith('$')) {
    return 'must be anchored: start with ^ and end with $';
  }
  const body = pattern.slice(1, -1);
  if ((body.length - body.replace(/\\+$/, '').length) % 2 === 1) {
    return 'must end with an unescaped $';
  }
  const open: GroupScan[] = [];
  for (let index = 0; index < body.length; index++) {
    const char = body[index];
    if (char === '\\') {
      if (/[0-9k]/.test(body[index + 1] ?? '')) {
        return 'has a backreference';
      }
      index++;
    } else if (char === '[') {
      const first = body[index + 1] === '^' ? index + 2 : index + 1;
      if (body[first] === ']') {
        return 'has an empty character class';
      }
      for (index = first; index < body.length && body[index] !== ']'; index++) {
        if (body[index] === '\\') {
          index++;
        }
      }
    } else if (char === '(') {
      if (body[index + 1] === '?' && body.slice(index, index + 3) !== '(?:') {
        return 'has a group that is not a plain or (?: group';
      }
      open.push({ hasAlternation: false, hasGroup: false });
    } else if (char === '|') {
      open.forEach((group) => (group.hasAlternation = true));
    } else if (char === ')') {
      const group = open.pop();
      if (group == null) {
        return 'has an unbalanced group';
      }
      const next = body[index + 1];
      if (next === '+' || next === '*' || next === '{') {
        return 'has a quantified group, which can backtrack without end';
      }
      if (next === '?' && (group.hasAlternation || group.hasGroup)) {
        return 'has an optional group that holds an alternation or another group';
      }
      const parent = open[open.length - 1];
      if (parent != null) {
        parent.hasGroup = true;
      }
    }
  }
  return open.length > 0 ? 'has an unbalanced group' : null;
}

/**
 * The linear-time (RE2) matcher of a `pattern` condition, or `null` when it is not one this check honours: a pattern
 * `readCallPatternProblem` names, or one RE2 does not compile. The body is wrapped whole, so a top-level alternation (`^a|b$`)
 * cannot leave one side unanchored, and a value of any length cannot make the match take more than linear time.
 */
function anchoredMatcher(pattern: string): RE2JS | null {
  const cached = compiled.get(pattern);
  if (cached !== undefined) {
    return cached;
  }
  let regex: RE2JS | null = null;
  if (readCallPatternProblem(pattern) == null) {
    try {
      regex = RE2JS.compile(`^(?:${pattern.slice(1, -1)})$`);
    } catch {
      regex = null;
    }
  }
  compiled.set(pattern, regex);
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
    return anchoredMatcher(condition.pattern)?.matcher(value).matches() === true;
  }
  return false;
}

/** The rules a policy holds for one runtime tool name, `<tool>_mcp_<server>`. */
export function readCallRules(
  policy: TToolApprovalPolicy | undefined,
  toolName: string,
): TToolApprovalReadCall[] {
  return Array.isArray(policy?.readCalls)
    ? policy.readCalls.filter((rule) => rule.tool === toolName)
    : [];
}

/** Whether a call of this tool can be a read or a write by its arguments, so its approval cannot be decided by name. */
export function hasReadCallRules(
  policy: TToolApprovalPolicy | undefined,
  toolName: string,
): boolean {
  return readCallRules(policy, toolName).length > 0;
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
 * The policy with every tool that has `readCalls` rules allowed by name. The renderer writes no `allow` entry for such a tool: the
 * head grants it here, from the rules it has loaded, so a head that dropped the rules (an older image, an override that replaced
 * them) has nothing to allow and the tool asks. `createReadCallsHook` then tightens the allowance call by call.
 */
export function withReadCallAllows(
  policy: TToolApprovalPolicy | undefined,
): TToolApprovalPolicy | undefined {
  if (!policy || !Array.isArray(policy.readCalls) || policy.readCalls.length === 0) {
    return policy;
  }
  const allow = policy.allow ?? [];
  const tools = [...new Set(policy.readCalls.map((rule) => rule.tool))].filter(
    (tool) => !allow.includes(tool),
  );
  return tools.length === 0 ? policy : { ...policy, allow: [...allow, ...tools] };
}

/** What is wrong with the rules a policy holds: a pattern this check cannot honour never matches, so its rule never makes a read. */
export function readCallProblems(policy: TToolApprovalPolicy | undefined): string[] {
  const problems: string[] = [];
  for (const rule of Array.isArray(policy?.readCalls) ? policy.readCalls : []) {
    for (const condition of rule.when) {
      if (condition.pattern == null || anchoredMatcher(condition.pattern) != null) {
        continue;
      }
      const problem =
        readCallPatternProblem(condition.pattern) ?? 'does not compile as an RE2 pattern';
      problems.push(`${rule.tool}: the pattern of "${condition.argument}" ${problem}`);
    }
  }
  return problems;
}

/**
 * The `PreToolUse` hook that makes a call of a read-by-arguments tool ask unless it is one of the
 * policy's reads. The tool is allowed by name (`withReadCallAllows`); this hook can only tighten that allowance, so
 * a call it does not recognise pauses for approval, and a policy with no rules for the tool is left to
 * the static lists. The policy is read per call, so aliases discovered mid-run apply. A check that throws asks too:
 * the SDK would otherwise run the call under the allowance.
 */
export function createReadCallsHook(
  getPolicy: () => TToolApprovalPolicy | undefined,
): HookCallback<'PreToolUse'> {
  return async (input) => {
    const rules = readCallRules(getPolicy(), input.toolName);
    if (rules.length === 0) {
      return {};
    }
    try {
      if (isReadCall(rules, input.toolInput)) {
        return {};
      }
      return { decision: 'ask', reason: askReason(input.toolName, rules, input.toolInput) };
    } catch {
      return {
        decision: 'ask',
        reason: `\`${input.toolName}\` could not be checked, so it is treated as a write.`,
      };
    }
  };
}
