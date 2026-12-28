/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * The sheet's words for what the head answers with codes: the three levels of a connector, why a level is not offered and why
 * a save was refused. A code with no words here is never shown: it reads as a plain "not available" or "could not save".
 */
import type { AgentLevel, AgentRefusal } from '~/data-provider';
import type { TranslationKeys } from '~/hooks';

export const LEVELS: readonly AgentLevel[] = ['read', 'prepare', 'write'];

export const LEVEL_NAMES: Record<AgentLevel, TranslationKeys> = {
  read: 'com_own_agents_level_read',
  prepare: 'com_own_agents_level_prepare',
  write: 'com_own_agents_level_write',
};

export const LEVEL_TEXTS: Record<AgentLevel, TranslationKeys> = {
  read: 'com_own_agents_level_read_text',
  prepare: 'com_own_agents_level_prepare_text',
  write: 'com_own_agents_level_write_text',
};

/** Why a level is missing, by the code of `GET /options`. */
const REASONS: Partial<Record<string, TranslationKeys>> = {
  nothing_read_only: 'com_own_agents_why_nothing_read_only',
  everything_asks: 'com_own_agents_why_everything_asks',
  same_as_read: 'com_own_agents_why_same_as_read',
  same_as_write: 'com_own_agents_why_same_as_write',
  browser: 'com_own_agents_why_browser',
  all_denied: 'com_own_agents_why_all_denied',
  not_listed: 'com_own_agents_why_not_listed',
  not_classified: 'com_own_agents_why_not_classified',
  unavailable: 'com_own_agents_why_unavailable',
};

/** The levels not offered, one group for each reason; a group with no words has none. */
export function missingLevels(
  missing: Partial<Record<AgentLevel, string>>,
  levels: AgentLevel[],
): { levels: AgentLevel[]; why?: TranslationKeys }[] {
  const groups = new Map<TranslationKeys | undefined, AgentLevel[]>();
  for (const level of LEVELS) {
    if (levels.includes(level)) {
      continue;
    }
    const why = REASONS[missing[level] ?? ''];
    groups.set(why, [...(groups.get(why) ?? []), level]);
  }
  return [...groups].map(([why, of]) => ({ levels: of, why }));
}

export type SheetField = 'name' | 'look' | 'answer' | 'model' | 'instructions' | 'tools' | 'save';

export type SheetError = { field: SheetField; text: TranslationKeys; max?: number };

type Limits = {
  agents: number;
  connectors: number;
  name: number;
  description: number;
  instructions: number;
};

/** The limits the head holds, for the sheet that has not read them yet. */
export const LIMITS: Limits = {
  agents: 20,
  connectors: 30,
  name: 40,
  description: 160,
  instructions: 8000,
};

/** The field a refusal is about, and its sentence. */
export function refusalOf({ code, field }: AgentRefusal, limits: Limits = LIMITS): SheetError {
  switch (code) {
    case 'name_required':
      return { field: 'name', text: 'com_own_agents_err_name_required' };
    case 'name_taken':
      return { field: 'name', text: 'com_own_agents_err_name_taken' };
    case 'line_break':
      return { field: 'name', text: 'com_own_agents_err_line_break' };
    case 'too_long':
      if (field === 'name' || field === 'instructions') {
        return { field, text: 'com_own_agents_err_too_long', max: limits[field] };
      }
      break;
    case 'unknown_value':
      if (field === 'look' || field === 'answer') {
        return { field, text: 'com_own_agents_err_unknown_value' };
      }
      break;
    case 'unknown_model':
      return { field: 'model', text: 'com_own_agents_err_unknown_model' };
    case 'too_many_connectors':
      return { field: 'tools', text: 'com_own_agents_err_tool_limit', max: limits.connectors };
    case 'agent_limit':
      return { field: 'save', text: 'com_own_agents_err_agent_limit', max: limits.agents };
    case 'not_ready':
      return { field: 'save', text: 'com_own_agents_err_not_ready' };
    case 'draft_changed':
    case 'no_draft':
      return { field: 'save', text: 'com_own_agents_err_draft_changed' };
    case 'not_found':
      return { field: 'save', text: 'com_own_agents_err_not_found' };
  }
  return { field: 'save', text: 'com_own_agents_err_save' };
}
