import type {
  TToolApprovalChatCall,
  TToolApprovalPolicy,
  TToolApprovalReadCallCondition,
} from 'librechat-data-provider';
import { conditionHolds, isAbsent } from './readCalls';
import { isHintedRead } from './hints';

/**
 * What a chat runs without a card on the connectors the product knows (`toolApproval.chat`, written by the render from
 * `services/settings/connector-catalog/chat.mjs`). Only the chat's own hook and the write receipts read it.
 */

/**
 * A mention, an image or an embed (any tag but a link's), a style that fetches or a formula: what reaches somebody, or is fetched
 * by itself, once saved. A link is followed only by who clicks it.
 */
const MARKUP = /<(?!a\s+href\s*=|\/a>)[a-z!/?@#]|@|\[~|!\[|url\s*\(|\/profiles\/|^\s*=/i;
/** A web address as written: an `@` inside one mentions nobody. A mention by a profile's address is looked for first. */
const ADDRESS = /https?:\/\/(?:[^\s<>()[\]"'@]|(?<=[a-z0-9/])@)+/gi;
const PROFILE = /\/profiles\//i;
/** Text that is a structure written out: judged as that structure. */
const WRITTEN_OUT = /^\s*(\[\s*[[{"]|\{\s*")/;
const MAX_TEXT = 65536;

function isPlain(value: unknown, keys: ReadonlySet<string>): boolean {
  if (value == null || typeof value === 'number' || typeof value === 'boolean') {
    return true;
  }
  if (typeof value === 'string') {
    if (value.length > MAX_TEXT) {
      return false;
    }
    if (!WRITTEN_OUT.test(value)) {
      return !PROFILE.test(value) && !MARKUP.test(value.replace(ADDRESS, ' '));
    }
    try {
      return isPlain(JSON.parse(value), keys);
    } catch {
      return false;
    }
  }
  if (Array.isArray(value)) {
    return value.every((each) => isPlain(each, keys));
  }
  if (typeof value !== 'object') {
    return false;
  }
  return Object.entries(value).every(([key, inner]) => keys.has(key) && isPlain(inner, keys));
}

function matchesCall(rule: TToolApprovalChatCall, args: Record<string, unknown>): boolean {
  const when: TToolApprovalReadCallCondition[] = rule.when ?? [];
  if (!when.every((condition) => conditionHolds(condition, args, false))) {
    return false;
  }
  const named = [...when, ...(rule.optional ?? [])];
  const plain = new Set(rule.plain ?? []);
  return Object.entries(args).every(([argument, value]) => {
    if (isAbsent(value)) {
      return true;
    }
    const conditions = named.filter((condition) => condition.argument === argument);
    if (conditions.length > 0) {
      return conditions.every((condition) => conditionHolds(condition, args, false));
    }
    return plain.has(argument) && isPlain(value, plain);
  });
}

function matchesAny(
  rules: readonly TToolApprovalChatCall[] | undefined,
  toolName: string,
  args: unknown,
): boolean {
  if (args == null || typeof args !== 'object' || Array.isArray(args)) {
    return false;
  }
  const input = args as Record<string, unknown>;
  return rules?.some((rule) => rule.tools.includes(toolName) && matchesCall(rule, input)) === true;
}

/** Whether a chat call only reads: it runs without a card, and nothing of it is receipted. */
export function isChatRead(
  policy: TToolApprovalPolicy | undefined,
  toolName: string,
  args: unknown,
): boolean {
  return (
    policy?.chat?.reads?.includes(toolName) === true ||
    isHintedRead(policy, toolName) ||
    matchesAny(policy?.chat?.readCalls, toolName, args)
  );
}

/** Whether a chat runs some call of this tool without a card, whatever that call's arguments must be. */
export function isChatFreeByName(
  policy: TToolApprovalPolicy | undefined,
  toolName: string,
): boolean {
  const ruled = (rules: readonly TToolApprovalChatCall[] | undefined) =>
    rules?.some((rule) => rule.tools.includes(toolName)) === true;
  return (
    policy?.chat?.reads?.includes(toolName) === true ||
    isHintedRead(policy, toolName) ||
    ruled(policy?.chat?.readCalls) ||
    ruled(policy?.chat?.writeCalls)
  );
}

/** Whether a chat runs this call without a card: a read, or a change that can be undone. */
export function isChatFree(
  policy: TToolApprovalPolicy | undefined,
  toolName: string,
  args: unknown,
): boolean {
  return isChatRead(policy, toolName, args) || matchesAny(policy?.chat?.writeCalls, toolName, args);
}
