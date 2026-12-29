import { TABS } from '~/components/Nav/Settings/types';
import { registry } from '~/components/Nav/Settings/registry';
import type { RegistryPart, SettingsContextValue } from '~/components/Nav/Settings/types';
import { isOffered } from '~/components/Nav/Settings/types';
import type { TranslationKeys } from '~/hooks';
import { FEATURE_GROUPS } from './areas/Features';

/**
 * What the search of Impostazioni looks at: for each section, the words a person reads in it (its name, its description and the headings and labels
 * inside), in the language they read it in. The text is the locale's own, never a second list of English keywords.
 */

/** The headings inside each of the installation's areas. */
export const ADMIN_TERMS: Record<string, TranslationKeys[]> = {
  general: [
    'com_tenant_settings_general_identity',
    'com_tenant_settings_general_look',
    'com_tenant_settings_general_language',
    'com_tenant_settings_general_legal',
    'com_tenant_settings_palette',
  ],
  voices: [
    'com_tenant_settings_voices_instructions_title',
    'com_tenant_settings_voices_who',
    'com_tenant_settings_voices_agents_title',
  ],
  code: [
    'com_tenant_settings_code_trackers',
    'com_tenant_settings_code_projects',
    'com_tenant_settings_code_limits',
    'com_tenant_settings_code_runs',
    'com_tenant_settings_code_machines',
  ],
  outside: [
    'com_tenant_settings_outside_functions',
    'com_tenant_settings_outside_levels',
    'com_tenant_settings_outside_limits',
  ],
  login: [
    'com_tenant_settings_login_company',
    'com_tenant_settings_login_who',
    'com_tenant_settings_login_trial',
  ],
  skills: [
    'com_skills_tab_mine',
    'com_skills_tab_learned',
    'com_skills_tab_team',
    'com_skills_tab_product',
    'com_skills_tab_vendored',
    'com_skills_tab_changes',
    'com_skills_rules_title',
    'com_tenant_settings_skills_sources_title',
    'com_tenant_settings_skills_combine_title',
  ],
  connections: [
    'com_connections_tab_connectors',
    'com_connections_tab_browsers',
    'com_connections_tab_machines',
    'com_connections_tab_access',
    'com_tenant_settings_linked_title',
    'com_machines_hooks_title',
  ],
  models: [
    'com_tenant_settings_pool_accounts_title',
    'com_tenant_settings_pool_models_title',
    'com_tenant_settings_pool_spend_title',
    'com_tenant_settings_pool_limits_title',
    'com_tenant_settings_pool_grid_title',
    'com_tenant_settings_usage_alerts_title',
  ],
  people: [
    'com_tenant_settings_people_title',
    'com_tenant_settings_people_person_title',
    'com_tenant_settings_people_role_title',
  ],
  features: [
    ...FEATURE_GROUPS.flatMap((group) => [
      `com_tenant_settings_feat_group_${group.id}` as TranslationKeys,
      ...group.features.map((f) => `com_tenant_settings_feat_${f.id}` as TranslationKeys),
    ]),
    'com_tenant_settings_feat_group_misc',
    'com_tenant_settings_feat_cleanup_title',
    'com_tenant_settings_health_title',
  ],
  mail: [
    'com_tenant_settings_mail_server_title',
    'com_tenant_settings_mail_test_title',
    'com_tenant_settings_mail_dns_title',
  ],
  storage: [
    'com_tenant_settings_storage_where_title',
    'com_tenant_settings_storage_types_title',
    'com_tenant_settings_storage_test_title',
  ],
  history: ['com_tenant_settings_undo_heading', 'com_tenant_settings_activity'],
  backup: [
    'com_tenant_settings_backup_now_title',
    'com_tenant_settings_backup_key_title',
    'com_tenant_settings_backup_dir_title',
    'com_tenant_settings_backup_schedule_title',
    'com_tenant_settings_backup_copies_title',
  ],
  updates: [
    'com_tenant_settings_updates_running_title',
    'com_tenant_settings_updates_action_title',
    'com_tenant_settings_updates_back_title',
  ],
};

/** The headings inside a person's own section that the registry does not draw: Account's notifications and app, Connessioni's tabs. */
export const PERSON_TERMS: Record<string, TranslationKeys[]> = {
  account: [
    'com_settings_reach_title',
    'com_settings_reach_test',
    'com_settings_reach_home_title',
    'com_settings_reach_install',
  ],
  'my-models': [
    'com_tenant_settings_jobs_group_answer',
    'com_tenant_settings_jobs_group_behind',
    'com_tenant_settings_jobs_group_alone',
    'com_ui_initiative',
  ],
  'my-connections': [
    'com_connections_tab_connectors',
    'com_connections_tab_browsers',
    'com_connections_tab_machines',
    'com_connections_tab_access_mine',
    'com_machines_hooks_title',
  ],
};

/**
 * The names a section drawn from the registry shows: each tab it takes, the blocks of the tab and the label of every setting that shows for this person.
 * It follows the same filters as the page itself, so a word never leads to a section that does not have it.
 */
export function registryTerms(parts: RegistryPart[], ctx: SettingsContextValue): TranslationKeys[] {
  const keys: TranslationKeys[] = [];
  for (const part of parts) {
    const tab = TABS.find((t) => t.id === part.tab);
    if (!tab || (tab.show && !tab.show(ctx))) continue;
    if (!part.sections) keys.push(tab.labelKey);
    for (const section of tab.sections) {
      if (part.sections && !part.sections.includes(section.id)) continue;
      const entries = registry.filter(
        (e) => e.tab === part.tab && e.section === section.id && isOffered(e, ctx),
      );
      if (entries.length === 0) continue;
      keys.push(section.labelKey, ...entries.map((e) => e.labelKey));
    }
  }
  return keys;
}

/** Lower case with the accents taken off, so "Notifiche", "notifiche" and "Notìfiche" are one word. */
export function normalise(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase().trim();
}

export function tokens(query: string): string[] {
  return normalise(query).split(/\s+/).filter(Boolean);
}

export type SearchHit = {
  /** The labels inside the section that hold a word of the search, at most three; none when only the name or the description does. */
  labels: string[];
};

/**
 * Whether a section answers a search: every word of it is in the section's name, its description or one of its labels. `null` is no match.
 */
export function search(
  query: string,
  title: string,
  text: string,
  labels: string[],
): SearchHit | null {
  const words = tokens(query);
  if (words.length === 0) return { labels: [] };
  const own = normalise(`${title} ${text}`);
  const inside = labels.map((label) => ({ label, plain: normalise(label) }));
  const found = words.every(
    (word) => own.includes(word) || inside.some(({ plain }) => plain.includes(word)),
  );
  if (!found) return null;
  const seen = new Set<string>();
  const hits: string[] = [];
  for (const { label, plain } of inside) {
    if (seen.has(label) || !words.some((word) => plain.includes(word))) continue;
    seen.add(label);
    hits.push(label);
  }
  return { labels: hits.filter((label) => label !== title).slice(0, 3) };
}
