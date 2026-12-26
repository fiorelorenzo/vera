/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * The gesture the face makes for the tool that runs, decided here from the tool's name and its connector, never by the model
 * (the table of `docs/develop/head/new-chat.md`). The head's own tools go by the kind `getToolIconType` gives them and the send tools by
 * `messageKindForTool`, the two classifications the tool cards already use; a connector's tools by the rules below, first match
 * wins. A tool with no rule is plain `working`.
 */
import { messageKindForTool } from '@librechat/chat';
import { Constants } from 'librechat-data-provider';
import type { ToolIconType } from '~/components/Chat/Messages/Content/ToolOutput/ToolIcon';
import { getToolIconType } from '~/components/Chat/Messages/Content/ToolOutput/ToolIcon';
import type { FaceExpression } from './ids';

/** The head's own tools. A type not listed goes by the rules below, like a connector's tool. */
const BUILT_IN: Partial<Record<ToolIconType, FaceExpression>> = {
  web_search: 'browsing',
  image_gen: 'drawing',
  execute_code: 'coding',
  bash_tool: 'coding',
  subagent: 'asking',
  agent_handoff: 'asking',
  memory: 'remembering',
  file_search: 'documents',
  read_file: 'documents',
  skill: 'documents',
  create_file: 'writing',
  edit_file: 'writing',
};

interface Rule {
  gesture: FaceExpression;
  tool?: RegExp;
  connector?: RegExp;
}

/** Tool names are snake_case (`search_drive_files`) or PascalCase (`MessageSendText`): a word is matched whole where it could hide in another. */
const RULES: readonly Rule[] = [
  { gesture: 'secret', tool: /secret|password/i },
  { gesture: 'reminder', tool: /remind|schedul(?!e_message)|^watch_/i },
  { gesture: 'sending', tool: /^(send|reply|forward)_|(^|_)post_message$/i },
  { gesture: 'writing', tool: /^(draft|compose)_|(^|_)draft$/i },
  {
    gesture: 'remembering',
    tool: /memor|^(recall|retain|reflect|sync_retain)$/i,
    connector: /hindsight|memory/i,
  },
  {
    gesture: 'drawing',
    tool: /picture|^image_(gen|edit)|(generate|create|edit)_(an_)?image|^draw_/i,
  },
  {
    gesture: 'coding',
    tool: /^code_(run|plan)|^workspace_run$|run_tools_with_|code_interpreter|execute_code|(^|_)bash(_|$)|_code$/i,
    connector: /^(sandbox|code)$/i,
  },
  {
    gesture: 'travelling',
    tool: /(^|_)(places?|directions|routes?|flights?|hotels?)(_|$)|geocode|distance_matrix|^maps_/i,
    connector: /maps?$|places|travel|flight|transit/i,
  },
  {
    gesture: 'browsing',
    tool: /^web_|search_web|deep_research|^fetch(_url)?$|^browse|scrape|crawl/i,
    connector: /^(web|websearch|brave|tavily|firecrawl|exa)([_-]|$)/i,
  },
  {
    gesture: 'calendar',
    tool: /(^|_)(events?|calendars?|freebusy|availability)(_|$)/i,
    connector: /calendar/i,
  },
  {
    gesture: 'mail',
    tool: /gmail|(^|_)e?mails?(_|$)|(^|_)inbox(_|$)/i,
    connector: /mail|outlook/i,
  },
  {
    gesture: 'messages',
    tool: /^(Message|Chat)|(^|_)(messages?|chats?|conversations?)(_|$)/,
    connector: /telegram|whatsapp|openwa|slack|signal|discord|teams/i,
  },
  {
    gesture: 'numbers',
    tool: /sheet|table_rows|invoice|payment|balance|^stripe_|sql|^(db_|run_)?query$|chart|analytics/i,
    connector: /stripe|^db|database|postgres|sheets|warehouse|billing|analytics/i,
  },
  {
    gesture: 'writing',
    tool: /^(create|write|edit|modify|update|save|append|insert|publish|propose)_|^page_(create|edit)$|^workspace_(write|edit)$|^add_project_note$/i,
  },
  {
    gesture: 'documents',
    tool: /(^|_)(drive|docs?|documents?|files?|pages?|presentations?|notes?|artifacts?|skills?|issues?|projects?|contacts?|tickets?)(_|$)|^workspace_/i,
    connector:
      /drive|docs|notion|linear|jira|github|pages|projects|files|workspace|artifacts|skills|notes|confluence/i,
  },
];

/** `connector` is the MCP server, `''` for one of the head's own tools. */
export function gestureOf(connector: string, tool: string): FaceExpression {
  if (connector === '') {
    const own = BUILT_IN[getToolIconType(tool)];
    if (own != null) {
      return own;
    }
  } else if (messageKindForTool(`${tool}${Constants.mcp_delimiter}${connector}`) != null) {
    return 'sending';
  }
  const rule =
    RULES.find((r) => r.tool?.test(tool) === true) ??
    RULES.find((r) => r.connector?.test(connector) === true);
  return rule?.gesture ?? 'working';
}
