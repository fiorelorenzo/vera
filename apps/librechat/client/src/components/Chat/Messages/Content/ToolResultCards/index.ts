import { ContentTypes, resultCardKind } from 'librechat-data-provider';
import type { ResultCardKind } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
import { parseCalendarEvents } from './calendar';
import type { CalendarCardData } from './calendar';
import { parseLinearIssues } from './linear';
import type { LinearCardData } from './linear';
import { parseStripeList } from './stripe';
import type { StripeCardData } from './stripe';
import { parseCodeReport } from './codeReport';
import type { CodeReportData } from './codeReport';
import { isRecord } from './safe';

export type ToolResultCardData =
  | LinearCardData
  | CalendarCardData
  | StripeCardData
  | CodeReportData;

/** One parser per card of the shared list (`librechat-data-provider`, `drawnTools.ts`), which also keeps their results whole. */
export const RESULT_CARD_PARSERS: Record<
  ResultCardKind,
  (output: string) => ToolResultCardData | null
> = {
  linearIssues: parseLinearIssues,
  calendarEvents: parseCalendarEvents,
  stripeList: parseStripeList,
  codeReport: parseCodeReport,
};

/** Whether a mounted tool name (`<tool>_mcp_<server>`) is one a card exists for. */
export function hasToolResultCard(name: unknown): boolean {
  return resultCardKind(name) != null;
}

/**
 * The card for one finished call, or `null`. Keyed by the mounted tool name of a call that
 * happened, so a voice that lacks the tool never reaches this. An error output, an unknown tool
 * and any output a parser does not recognise all yield `null`.
 */
export function parseToolResultCard(name: unknown, output: unknown): ToolResultCardData | null {
  const kind = resultCardKind(name);
  if (kind == null || typeof output !== 'string' || output.length === 0) {
    return null;
  }
  return RESULT_CARD_PARSERS[kind](output);
}

export interface ToolResultCardItem {
  key: string;
  name: string;
  output: string;
}

/**
 * The finished, successful calls in a run of content parts that a card exists for, in order.
 * Used where a collapsed group or phase would otherwise hide the card: the group hoists them
 * out of its fold the way it hoists attachments.
 */
function collect(
  parts: ReadonlyArray<TMessageContentParts | undefined | null>,
): ToolResultCardItem[] {
  const items: ToolResultCardItem[] = [];
  for (const part of parts) {
    if (part == null || part.type !== ContentTypes.TOOL_CALL) {
      continue;
    }
    const call: unknown = part[ContentTypes.TOOL_CALL];
    if (!isRecord(call) || typeof call.name !== 'string' || !hasToolResultCard(call.name)) {
      continue;
    }
    const { name, output, id, runStepStatus } = call;
    if (
      typeof name !== 'string' ||
      typeof output !== 'string' ||
      output.length === 0 ||
      runStepStatus === 'failed' ||
      runStepStatus === 'cancelled'
    ) {
      continue;
    }
    items.push({ key: typeof id === 'string' && id ? id : `${items.length}`, name, output });
  }
  return items;
}

export function collectToolResultCards(
  parts: ReadonlyArray<TMessageContentParts | undefined | null>,
): ToolResultCardItem[] {
  try {
    return collect(parts);
  } catch {
    return [];
  }
}

export { parseCalendarEvents, parseLinearIssues, parseStripeList };
export type { CalendarCardData, LinearCardData, StripeCardData };
