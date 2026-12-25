import type { NavLink } from '~/common';
import type { TranslationKeys } from '~/hooks';

/**
 * The word a rail entry is named by when its name is written out: one or two words, because a rail is
 * narrow. An entry's own title is its tooltip and accessible name and stays whole ("Scheduled chats",
 * "Approval ledger"); the short form here is the label beside or under its icon.
 */
const RAIL_LABEL_KEYS: Record<string, TranslationKeys> = {
  conversations: 'com_ui_chats',
  skills: 'com_ui_skills',
  prompts: 'com_ui_prompts',
  bookmarks: 'com_sidepanel_conversation_tags',
  'workspace-files': 'com_workspace_navigation',
  artifacts: 'com_artifacts_navigation',
  'memory-browser': 'com_memory_navigation',
  schedules: 'com_nav_rail_schedules',
  approvals: 'com_nav_rail_approvals',
  code: 'com_code_queue_title',
  'tenant-settings': 'com_tenant_settings_title',
  insights: 'com_insights_navigation',
};

export function railLabelKey(link: NavLink): TranslationKeys {
  return RAIL_LABEL_KEYS[link.id] ?? link.title;
}
