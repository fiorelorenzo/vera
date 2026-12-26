import type { TranslationKeys } from '~/hooks';
import { toolLabel } from '~/components/TenantSettings/connectors/ops';

/**
 * The steps of the most used connectors read in Italian when the page is in Italian (docs/develop/decisions.md, 2026-12-03):
 * Linear, GitHub, Google Workspace, memory, dispatch, the browser and web search. A small table, not a translation of every tool: a
 * name is turned only when it is whole in the table (`step`) or is a known verb and a known object (`list_issues`). Anything else, and
 * every other language, keeps the connector's own words ({@link toolLabel}), so an unknown tool is never half translated.
 */

const STEPS: Record<string, TranslationKeys> = {
  web_search: 'com_ui_tool_step_web_search',
  web_fetch: 'com_ui_tool_step_web_fetch',
  take_snapshot: 'com_ui_tool_step_take_snapshot',
  take_screenshot: 'com_ui_tool_step_take_screenshot',
  navigate_page: 'com_ui_tool_step_navigate_page',
  new_page: 'com_ui_tool_step_new_page',
  list_pages: 'com_ui_tool_step_list_pages',
  click: 'com_ui_tool_step_click',
  fill: 'com_ui_tool_step_fill',
  press_key: 'com_ui_tool_step_press_key',
  type_text: 'com_ui_tool_step_type_text',
  wait_for: 'com_ui_tool_step_wait_for',
  retain: 'com_ui_tool_step_retain',
  recall: 'com_ui_tool_step_recall',
  reflect: 'com_ui_tool_step_reflect',
  answer_run: 'com_ui_tool_step_answer_run',
  stop_run: 'com_ui_tool_step_stop_run',
  dispatch_issue: 'com_ui_tool_step_dispatch_issue',
  dispatch_repo_task: 'com_ui_tool_step_dispatch_repo_task',
  dispatch_research: 'com_ui_tool_step_dispatch_research',
  workspace_run: 'com_ui_tool_step_workspace_run',
  workspace_list: 'com_ui_tool_step_workspace_list',
  workspace_read: 'com_ui_tool_step_workspace_read',
  workspace_view_image: 'com_ui_tool_step_workspace_view_image',
  workspace_write: 'com_ui_tool_step_workspace_write',
  workspace_edit: 'com_ui_tool_step_workspace_edit',
  workspace_move: 'com_ui_tool_step_workspace_move',
  workspace_delete: 'com_ui_tool_step_workspace_delete',
  workspace_search: 'com_ui_tool_step_workspace_search',
  workspace_stat: 'com_ui_tool_step_workspace_stat',
  workspace_import: 'com_ui_tool_step_workspace_import',
  workspace_save_attachment: 'com_ui_tool_step_workspace_save_attachment',
  workspace_send_to_chat: 'com_ui_tool_step_workspace_send_to_chat',
};

/** The workspace server's tools reach the head with the server's prefix stripped (`run_mcp_workspace`), a name too common to read alone. */
const WORKSPACE_SERVER = 'workspace';

const VERBS: Record<string, TranslationKeys> = {
  list: 'com_ui_tool_verb_list',
  get: 'com_ui_tool_verb_get',
  read: 'com_ui_tool_verb_read',
  search: 'com_ui_tool_verb_search',
  find: 'com_ui_tool_verb_find',
  create: 'com_ui_tool_verb_create',
  update: 'com_ui_tool_verb_update',
  save: 'com_ui_tool_verb_save',
  delete: 'com_ui_tool_verb_delete',
  send: 'com_ui_tool_verb_send',
  draft: 'com_ui_tool_verb_draft',
  manage: 'com_ui_tool_verb_manage',
  modify: 'com_ui_tool_verb_modify',
  append: 'com_ui_tool_verb_append',
  export: 'com_ui_tool_verb_export',
  copy: 'com_ui_tool_verb_copy',
  query: 'com_ui_tool_verb_query',
  fetch: 'com_ui_tool_verb_fetch',
  navigate: 'com_ui_tool_verb_navigate',
  click: 'com_ui_tool_verb_click',
  fill: 'com_ui_tool_verb_fill',
  take: 'com_ui_tool_verb_take',
  type: 'com_ui_tool_verb_type',
  press: 'com_ui_tool_verb_press',
  answer: 'com_ui_tool_verb_answer',
  stop: 'com_ui_tool_verb_stop',
  retain: 'com_ui_tool_verb_retain',
  recall: 'com_ui_tool_verb_recall',
  reflect: 'com_ui_tool_verb_reflect',
  dispatch: 'com_ui_tool_verb_dispatch',
  mark: 'com_ui_tool_verb_mark',
  share: 'com_ui_tool_verb_share',
  wait: 'com_ui_tool_verb_wait',
};

const OBJECTS: Record<string, TranslationKeys> = {
  issue: 'com_ui_tool_obj_issue',
  issues: 'com_ui_tool_obj_issues',
  comment: 'com_ui_tool_obj_comment',
  comments: 'com_ui_tool_obj_comments',
  project: 'com_ui_tool_obj_project',
  projects: 'com_ui_tool_obj_projects',
  document: 'com_ui_tool_obj_document',
  documents: 'com_ui_tool_obj_documents',
  team: 'com_ui_tool_obj_team',
  teams: 'com_ui_tool_obj_teams',
  user: 'com_ui_tool_obj_user',
  users: 'com_ui_tool_obj_users',
  cycles: 'com_ui_tool_obj_cycles',
  milestone: 'com_ui_tool_obj_milestone',
  milestones: 'com_ui_tool_obj_milestones',
  issue_labels: 'com_ui_tool_obj_issue_labels',
  notifications: 'com_ui_tool_obj_notifications',
  status_updates: 'com_ui_tool_obj_status_updates',
  status_update: 'com_ui_tool_obj_status_update',
  initiatives: 'com_ui_tool_obj_initiatives',
  initiative: 'com_ui_tool_obj_initiative',
  pull_request: 'com_ui_tool_obj_pull_request',
  pull_requests: 'com_ui_tool_obj_pull_requests',
  commits: 'com_ui_tool_obj_commits',
  commit: 'com_ui_tool_obj_commit',
  file_contents: 'com_ui_tool_obj_file_contents',
  repositories: 'com_ui_tool_obj_repositories',
  branches: 'com_ui_tool_obj_branches',
  code: 'com_ui_tool_obj_code',
  workflow_runs: 'com_ui_tool_obj_workflow_runs',
  pull_request_files: 'com_ui_tool_obj_pull_request_files',
  gmail_messages: 'com_ui_tool_obj_gmail_messages',
  gmail_message_content: 'com_ui_tool_obj_gmail_message_content',
  gmail_message: 'com_ui_tool_obj_gmail_message',
  gmail_thread_content: 'com_ui_tool_obj_gmail_thread_content',
  gmail_labels: 'com_ui_tool_obj_gmail_labels',
  gmail_message_labels: 'com_ui_tool_obj_gmail_message_labels',
  events: 'com_ui_tool_obj_events',
  event: 'com_ui_tool_obj_event',
  calendars: 'com_ui_tool_obj_calendars',
  drive_files: 'com_ui_tool_obj_drive_files',
  drive_items: 'com_ui_tool_obj_drive_items',
  drive_file_content: 'com_ui_tool_obj_drive_file_content',
  drive_file: 'com_ui_tool_obj_drive_file',
  sheet_values: 'com_ui_tool_obj_sheet_values',
  spreadsheets: 'com_ui_tool_obj_spreadsheets',
  spreadsheet: 'com_ui_tool_obj_spreadsheet',
  spreadsheet_info: 'com_ui_tool_obj_spreadsheet_info',
  doc_as_markdown: 'com_ui_tool_obj_doc_as_markdown',
  docs: 'com_ui_tool_obj_docs',
  doc: 'com_ui_tool_obj_doc',
  memory: 'com_ui_tool_obj_memory',
  memories: 'com_ui_tool_obj_memories',
  runs: 'com_ui_tool_obj_runs',
  run: 'com_ui_tool_obj_run',
  run_output: 'com_ui_tool_obj_run_output',
  repo_task: 'com_ui_tool_obj_repo_task',
  snapshot: 'com_ui_tool_obj_snapshot',
  screenshot: 'com_ui_tool_obj_screenshot',
  page: 'com_ui_tool_obj_page',
  pages: 'com_ui_tool_obj_pages',
  console_messages: 'com_ui_tool_obj_console_messages',
  network_requests: 'com_ui_tool_obj_network_requests',
  web: 'com_ui_tool_obj_web',
};

const own = (table: Record<string, TranslationKeys>, word: string): TranslationKeys | undefined =>
  Object.prototype.hasOwnProperty.call(table, word) ? table[word] : undefined;

const normalize = (tool: string, server?: string): string => {
  const name = tool
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[-\s]+/g, '_');
  return server === WORKSPACE_SERVER && !name.startsWith('workspace_') ? `workspace_${name}` : name;
};

const isItalian = (lang: string): boolean => lang.toLowerCase().startsWith('it');

/**
 * A short sentence for a tool that has one in the table (English and Italian pages), or undefined. A step that carries no `intent`
 * of its own reads this instead of the tool's raw name and command; the raw arguments stay in the expanded card.
 */
export function toolStepSentence(
  tool: string,
  localize: (key: TranslationKeys) => string,
  lang: string,
  server?: string,
): string | undefined {
  if (!isItalian(lang) && !lang.toLowerCase().startsWith('en')) {
    return undefined;
  }
  const whole = own(STEPS, normalize(tool, server));
  return whole ? localize(whole) : undefined;
}

/** A tool's name as a step reads it: the table's sentence on an English or Italian page, Italian verb and object when `lang` is Italian, else the tool's own words. */
export function toolStepLabel(
  tool: string,
  localize: (key: TranslationKeys) => string,
  lang: string,
  server?: string,
): string {
  const sentence = toolStepSentence(tool, localize, lang, server);
  if (sentence) {
    return sentence;
  }
  if (!isItalian(lang)) {
    return toolLabel(tool);
  }
  const name = normalize(tool, server);
  const at = name.indexOf('_');
  const verb = at > 0 ? own(VERBS, name.slice(0, at)) : undefined;
  const object = at > 0 ? own(OBJECTS, name.slice(at + 1)) : undefined;
  return verb && object ? `${localize(verb)} ${localize(object)}` : toolLabel(tool);
}
