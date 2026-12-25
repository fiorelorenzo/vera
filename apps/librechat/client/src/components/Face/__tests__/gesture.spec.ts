/**
 * @jest-environment jsdom
 */
import { splitMountedTool } from '~/components/Chat/Messages/Content/ToolResultCards/browserSessions';
import { gestureOf } from '../gesture';
import type { FaceExpression } from '../ids';

/** Tool names as the chat records them: a connector's carries `_mcp_<server>`, the head's own none. */
const TOOLS: Array<[FaceExpression, string[]]> = [
  ['mail', ['search_gmail_messages_mcp_gws', 'get_gmail_attachment_content_mcp_gws-work']],
  [
    'messages',
    ['list_messages_mcp_telegram', 'ChatList_mcp_whatsapp', 'conversations_history_mcp_slack'],
  ],
  ['calendar', ['get_events_mcp_gws', 'manage_event_mcp_gws', 'query_freebusy_mcp_google']],
  [
    'documents',
    [
      'search_drive_files_mcp_gws',
      'get_doc_content_mcp_gws',
      'list_issues_mcp_linear',
      'workspace_read_mcp_workspace',
      'file_search',
    ],
  ],
  [
    'numbers',
    [
      'read_sheet_values_mcp_gws',
      'stripe_api_read_mcp_stripe',
      'query_mcp_db',
      'run_query_mcp_warehouse',
    ],
  ],
  [
    'writing',
    [
      'draft_gmail_message_mcp_gws',
      'create_doc_mcp_gws',
      'save_issue_mcp_linear',
      'write_project_page_mcp_projects',
      'publish_artifact_mcp_vera_artifacts',
      'create_file',
    ],
  ],
  [
    'sending',
    [
      'send_gmail_message_mcp_gws-personal',
      'send_message_mcp_telegram',
      'MessageSendText_mcp_whatsapp',
      'reply_to_message_mcp_slack',
      'schedule_message_mcp_slack',
    ],
  ],
  ['browsing', ['web_search', 'web_search_mcp_websearch', 'web_fetch_mcp_websearch']],
  ['travelling', ['search_places_mcp_maps', 'get_directions_mcp_google-maps']],
  ['drawing', ['generate_picture', 'image_gen_oai']],
  ['coding', ['execute_code', 'bash_tool', 'workspace_run_mcp_workspace', 'run_tools_with_code']],
  ['remembering', ['recall_mcp_hindsight', 'retain_mcp_memory', 'set_memory']],
  ['asking', ['subagent', 'lc_transfer_to_agent_abc']],
  ['secret', ['request_secret_mcp_browser', 'fill_secret_mcp_browser-seaview']],
  ['reminder', ['watch_create_mcp_watch', 'create_schedule_mcp_notify']],
  [
    'working',
    [
      'tool_search',
      'present',
      'check_background_task',
      'calculate_mcp_example',
      'list_browser_profiles_mcp_escalation',
    ],
  ],
];

describe('the gesture of a tool', () => {
  it.each(TOOLS)('is %s', (gesture, names) => {
    for (const name of names) {
      const mount = splitMountedTool(name, undefined);
      expect([name, gestureOf(mount?.server ?? '', mount?.tool ?? name)]).toEqual([name, gesture]);
    }
  });
});
