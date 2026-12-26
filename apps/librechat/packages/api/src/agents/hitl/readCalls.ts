import { RE2JS } from 're2js';
import { APPROVAL_UNREADABLE_CALL } from 'librechat-data-provider';
import type { HookCallback } from '@librechat/agents';
import type {
  TToolApprovalPolicy,
  TToolApprovalReadCall,
  TToolApprovalReadCallCondition,
} from 'librechat-data-provider';
import { matchesToolWords } from './toolWords';
import { scriptRequests } from './readScript';

/** Longest argument value a rule reads: a longer one is not a call anybody listed as a read. */
const MAX_VALUE_LENGTH = 4096;
/** Longest script a `script` condition reads. */
const MAX_SCRIPT_LENGTH = 32768;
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

/**
 * What a URL parser reads of an argument: tabs and line breaks removed, the edges trimmed, and percent-escapes decoded once (`%2F` is
 * `/`, `%252F` is `%2F`). `null` when it does not decode, which the caller counts as unreadable.
 */
function decodedUrl(value: string): string | null {
  try {
    return decodeURIComponent(value.replace(/[\t\n\r]/g, '').trim());
  } catch {
    return null;
  }
}

const isAbsent = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  value === '' ||
  value === false ||
  (Array.isArray(value) && value.length === 0);

/**
 * Whether one condition holds on the call's arguments. `unreadable` is the answer when the condition cannot be evaluated (the
 * argument is missing, is not a text or is longer than a rule reads, the pattern is one this check does not honour, or the condition
 * sets neither or both of `oneOf` and `pattern`): `false` for a rule that lists reads, since a call that cannot be shown to be a read
 * is not one, and `true` for a rule that lists calls that ask, since a call that cannot be shown to be harmless asks.
 */
function conditionHolds(
  condition: TToolApprovalReadCallCondition,
  input: Record<string, unknown>,
  unreadable: boolean,
): boolean {
  const given = Object.prototype.hasOwnProperty.call(input, condition.argument);
  if (condition.absent === true) {
    return !given || isAbsent(input[condition.argument]);
  }
  if (!given) {
    return unreadable;
  }
  const value = input[condition.argument];
  if (condition.script != null) {
    if (typeof value !== 'string' || value.length > MAX_SCRIPT_LENGTH) {
      return unreadable;
    }
    const { client, reads } = condition.script;
    const requests = scriptRequests(value, client);
    if (requests == null) {
      return unreadable;
    }
    return requests.every((request) =>
      reads.some((when) => when.every((each) => conditionHolds(each, request, false))),
    );
  }
  if (typeof value !== 'string' || value.length > MAX_VALUE_LENGTH) {
    return unreadable;
  }
  if (condition.oneOf != null && condition.pattern == null && condition.decode !== true) {
    // A method is a method in any case and with spaces around it: `fetch` upper-cases it, so `get` is a GET.
    const folded = value.trim().toLowerCase();
    return condition.oneOf.some((text) => text.trim().toLowerCase() === folded);
  }
  if (condition.pattern != null && condition.oneOf == null) {
    const matcher = anchoredMatcher(condition.pattern);
    if (matcher == null) {
      return unreadable;
    }
    const text = condition.decode === true ? decodedUrl(value) : value;
    return text == null ? unreadable : matcher.matcher(text).matches();
  }
  return unreadable;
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

/** The `askCalls` rules a policy holds for one runtime tool name: the calls of that tool that ask, every other call running free. */
export function askCallRules(
  policy: TToolApprovalPolicy | undefined,
  toolName: string,
): TToolApprovalReadCall[] {
  return Array.isArray(policy?.askCalls)
    ? policy.askCalls.filter(
        (rule) => rule.tool === toolName || matchesToolWords(rule.tool, toolName),
      )
    : [];
}

/** Whether a call of this tool can be a read or a write by its arguments, so its approval cannot be decided by name. */
export function hasReadCallRules(
  policy: TToolApprovalPolicy | undefined,
  toolName: string,
): boolean {
  return readCallRules(policy, toolName).length > 0;
}

/** Whether the tool runs free except for the calls its `askCalls` rules name, so its approval cannot be decided by name either. */
export function hasAskCallRules(
  policy: TToolApprovalPolicy | undefined,
  toolName: string,
): boolean {
  return askCallRules(policy, toolName).length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** The arguments the rules look at, each once. */
function ruledArguments(rules: readonly TToolApprovalReadCall[]): string[] {
  return [...new Set(rules.flatMap((rule) => rule.when.map((condition) => condition.argument)))];
}

/**
 * The requests one call makes, each to be judged on its own. A generic tool may take a batch: an argument that is a list whose
 * entries hold the arguments the rules look at (`requests: [{ method, url }, ...]`). Every entry of such a list is a request, an entry
 * that is not an object one that cannot be read, and the call's own arguments are one more when they hold an argument of the rules
 * too. Beside a batch, an object or a list of objects the rules do not know is a request that cannot be read, since the tool may act on it.
 * A call with no such list is one request.
 */
function requestsOf(rules: readonly TToolApprovalReadCall[], toolInput: unknown): unknown[] {
  if (!isPlainObject(toolInput)) {
    return [toolInput];
  }
  const names = ruledArguments(rules);
  const holdsRuled = (value: unknown): boolean =>
    isPlainObject(value) && names.some((name) => Object.prototype.hasOwnProperty.call(value, name));
  const own: unknown[] = holdsRuled(toolInput) ? [toolInput] : [];
  const batched: unknown[] = [];
  const unknownParts: unknown[] = [];
  for (const value of Object.values(toolInput)) {
    if (Array.isArray(value) && value.some(holdsRuled)) {
      batched.push(...value);
    } else if (isPlainObject(value) || (Array.isArray(value) && value.some(isPlainObject))) {
      unknownParts.push(null);
    }
  }
  return batched.length === 0 ? [toolInput] : [...own, ...batched, ...unknownParts];
}

/**
 * The one matcher of both lists: whether one request satisfies at least one rule. `unreadable` is what a condition
 * that cannot be evaluated counts as (see `conditionHolds`), and the answer for arguments that are not a plain object.
 */
function matchesCallRules(
  rules: readonly TToolApprovalReadCall[],
  request: unknown,
  unreadable: boolean,
): boolean {
  if (!isPlainObject(request)) {
    return unreadable;
  }
  return rules.some((rule) =>
    rule.when.every((condition) => conditionHolds(condition, request, unreadable)),
  );
}

/**
 * Whether every request of one call satisfies at least one `readCalls` rule. Anything that is not a plain object of
 * arguments, or does not hold a condition's argument as a short string, is not a read.
 */
export function isReadCall(rules: readonly TToolApprovalReadCall[], toolInput: unknown): boolean {
  return requestsOf(rules, toolInput).every((request) => matchesCallRules(rules, request, false));
}

/**
 * Whether a request of one call matches at least one `askCalls` rule, so the call asks. Fails closed: a request whose arguments are not
 * a plain object, or that does not hold a condition's argument as a short string, or that meets a pattern this check does not honour, asks.
 */
export function isAskCall(rules: readonly TToolApprovalReadCall[], toolInput: unknown): boolean {
  return requestsOf(rules, toolInput).some((request) => matchesCallRules(rules, request, true));
}

function quoted(value: unknown): string {
  if (typeof value !== 'string') {
    return 'missing';
  }
  return JSON.stringify(
    value.length > MAX_QUOTED_LENGTH ? `${value.slice(0, MAX_QUOTED_LENGTH)}...` : value,
  );
}

/** The arguments a reason quotes back: those the rules look at, as the request at `index` has them, and which request of a batch it is. */
function seenArguments(
  rules: readonly TToolApprovalReadCall[],
  requests: readonly unknown[],
  index: number,
): string {
  const request = requests[index];
  const input = isPlainObject(request) ? request : {};
  const seen = ruledArguments(rules)
    .map(
      (name) =>
        `${name}: ${Object.prototype.hasOwnProperty.call(input, name) ? quoted(input[name]) : 'missing'}`,
    )
    .join(', ');
  return requests.length > 1 ? `request ${index + 1} of ${requests.length}, ${seen}` : seen;
}

/**
 * The sentence the model is told when a call of a read-by-arguments tool is not one of its reads: because a request is shown to be
 * something else, or, marked with `APPROVAL_UNREADABLE_CALL`, only because one could not be read.
 */
function askReason(
  toolName: string,
  rules: readonly TToolApprovalReadCall[],
  toolInput: unknown,
): string {
  const requests = requestsOf(rules, toolInput);
  const other = requests.findIndex((request) => !matchesCallRules(rules, request, true));
  const index =
    other >= 0 ? other : requests.findIndex((request) => !matchesCallRules(rules, request, false));
  const why = other >= 0 ? 'this call is not one of them' : APPROVAL_UNREADABLE_CALL;
  return (
    `\`${toolName}\` only runs without approval for the reads this tenant listed, and ${why} (${seenArguments(rules, requests, index)}), ` +
    'so it is treated as a write. It has not happened yet: approve to let it through, edit the arguments first if they are almost right, ' +
    'or reject to stop it.'
  );
}

/**
 * The sentence the model is told when a call of a tool that runs free asks: because a request is one of the calls its `askCalls` rules
 * name, or, when none is shown to be, because a request could not be read. The second is marked with `APPROVAL_UNREADABLE_CALL`, which
 * the card reads so it does not call a change what nobody could tell.
 */
function askCallReason(
  toolName: string,
  rules: readonly TToolApprovalReadCall[],
  toolInput: unknown,
): string {
  const requests = requestsOf(rules, toolInput);
  const listed = requests.findIndex((request) => matchesCallRules(rules, request, false));
  const why =
    listed >= 0
      ? `and this call is one of them (${seenArguments(rules, requests, listed)}).`
      : `and ${APPROVAL_UNREADABLE_CALL} (${seenArguments(
          rules,
          requests,
          requests.findIndex((request) => matchesCallRules(rules, request, true)),
        )}).`;
  return (
    `\`${toolName}\` runs without approval except for the calls this tenant listed as ones that cannot be taken back, ${why} ` +
    'It has not happened yet: approve to let it through, edit the arguments first if they are almost right, ' +
    'or reject to stop it.'
  );
}

/**
 * The policy with every tool that has `readCalls` or `askCalls` rules allowed by name. The renderer writes no `allow` entry for such a
 * tool: the head grants it here, from the rules it has loaded, so a head that dropped the rules (an older image, an override that
 * replaced them) has nothing to allow and a tool of `readCalls` asks. `createReadCallsHook` and `createAskCallsHook` then tighten
 * the allowance call by call.
 */
export function withCallRuleAllows(
  policy: TToolApprovalPolicy | undefined,
): TToolApprovalPolicy | undefined {
  const ruled = [...(policy?.readCalls ?? []), ...(policy?.askCalls ?? [])];
  if (!policy || ruled.length === 0) {
    return policy;
  }
  const allow = policy.allow ?? [];
  const tools = [...new Set(ruled.map((rule) => rule.tool))].filter(
    (tool) => !allow.includes(tool),
  );
  return tools.length === 0 ? policy : { ...policy, allow: [...allow, ...tools] };
}

/**
 * What is wrong with the rules a policy holds. A pattern this check cannot honour never matches in `readCalls`, so its rule never makes
 * a read; in `askCalls` the condition counts as met, so its rule asks for every call it could have matched.
 */
export function readCallProblems(policy: TToolApprovalPolicy | undefined): string[] {
  const problems: string[] = [];
  for (const rule of [...(policy?.readCalls ?? []), ...(policy?.askCalls ?? [])]) {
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
 * policy's reads. The tool is allowed by name (`withCallRuleAllows`); this hook can only tighten that allowance, so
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

/**
 * The `PreToolUse` hook that makes a call of a tool that runs free ask when it matches one of the policy's `askCalls` rules. The tool
 * is allowed by name (`withCallRuleAllows`, or by its server's own allowance); this hook can only tighten that, so a call that
 * matches no rule is left to the static lists. It fails closed: a tool that was guarded when the run started and has no rules now
 * (`guardedTools`), and a check that throws, ask.
 */
export function createAskCallsHook(
  getPolicy: () => TToolApprovalPolicy | undefined,
  guardedTools: readonly string[] = [],
): HookCallback<'PreToolUse'> {
  const guarded = new Set(guardedTools);
  return async (input) => {
    try {
      const rules = askCallRules(getPolicy(), input.toolName);
      if (rules.length === 0) {
        return guarded.has(input.toolName)
          ? {
              decision: 'ask',
              reason: `\`${input.toolName}\` asks because ${APPROVAL_UNREADABLE_CALL}.`,
            }
          : {};
      }
      if (isAskCall(rules, input.toolInput)) {
        return {
          decision: 'ask',
          reason: askCallReason(input.toolName, rules, input.toolInput),
        };
      }
      return {};
    } catch {
      return {
        decision: 'ask',
        reason: `\`${input.toolName}\` asks because ${APPROVAL_UNREADABLE_CALL}.`,
      };
    }
  };
}
