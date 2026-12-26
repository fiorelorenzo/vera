/**
 * TENANT-ONLY. Which calls are messages, and which argument is what (docs/develop/head/approvals.md, "Messages leave first").
 * A server's `messageTools` is the whole list of its sending tools. A server with none is one nobody described, and a tool of it
 * is a message only when its name and its schema prove it: a sending verb, one recipient, one text and nothing else required.
 * Anything else stays an ordinary question.
 */
import { Constants, normalizeServerName } from 'librechat-data-provider';
import type { ApprovalMessage, MessageFields, MessageTool } from 'librechat-data-provider';
import type { ServerLanguage } from '../../utils/personLanguage';
import { splitToolName, toolWords } from '../hitl/toolWords';

export interface MessageServer {
  messageTools?: Record<string, MessageTool>;
}

/** The description of the call of a mounted tool, or nothing when it is not a message. */
export type MessageDescriber = (toolName: string) => ApprovalMessage | undefined;

const VERBS = new Set(['send', 'reply', 'post', 'forward', 'schedule']);
const NOUNS = new Set(['message', 'msg', 'mail', 'email', 'dm', 'sms']);
/** Words that make a sending name something else: nothing reaches a person yet, or it reaches the maker. */
const NOT_A_MESSAGE = new Set(['draft', 'feedback']);

const RECIPIENTS = [
  'to',
  'recipient',
  'recipients',
  'to_chat_id',
  'chat_id',
  'chatid',
  'channel',
  'channel_id',
  'phone',
  'phone_number',
  'email',
];
const TEXTS = ['text', 'message', 'body', 'content', 'payload'];
const ACCOUNTS = ['session_id', 'sessionid', 'account', 'account_id', 'from'];
const ATTACHMENTS = ['attachments', 'file', 'files'];

type Property = { type?: unknown; items?: { type?: unknown } };

const isString = (property: Property | undefined): boolean => property?.type === 'string';
const isRecipient = (property: Property | undefined): boolean =>
  isString(property) || (property?.type === 'array' && isString(property.items));

/** What the schema of a tool nobody described proves about it. */
function deriveFields(tool: string, schema: unknown): MessageFields | undefined {
  const words = toolWords(tool).split('_');
  const verb = words.findIndex((word) => VERBS.has(word));
  if (
    verb < 0 ||
    verb > 1 ||
    words.some((word) => NOT_A_MESSAGE.has(word)) ||
    !(words.some((word) => NOUNS.has(word)) || words.at(-1) === words[verb])
  ) {
    return undefined;
  }
  const { properties, required } = (schema ?? {}) as {
    properties?: Record<string, Property>;
    required?: string[];
  };
  if (properties == null) {
    return undefined;
  }
  const names = Object.keys(properties);
  const among = (list: string[]) => names.filter((name) => list.includes(name.toLowerCase()));
  const recipients = among(RECIPIENTS);
  const texts = among(TEXTS);
  if (
    recipients.length !== 1 ||
    texts.length !== 1 ||
    !isRecipient(properties[recipients[0]]) ||
    !isString(properties[texts[0]])
  ) {
    return undefined;
  }
  const fields: MessageFields = { to: recipients, text: texts[0] };
  const [from] = among(ACCOUNTS);
  const attachments = among(ATTACHMENTS);
  const optional = {
    cc: among(['cc'])[0],
    bcc: among(['bcc'])[0],
    subject: among(['subject'])[0],
    from,
  };
  for (const [key, name] of Object.entries(optional)) {
    if (name != null) {
      fields[key as keyof typeof optional] = name;
    }
  }
  if (attachments.length > 0) {
    fields.attachments = attachments;
  }
  const known = new Set(Object.values(fields).flat());
  if (!(required ?? []).every((name) => known.has(name))) {
    return undefined;
  }
  /** Everything that leaves is shown, whatever it is called. */
  const details = names.filter((name) => !known.has(name));
  return details.length > 0 ? { ...fields, details } : fields;
}

function toApprovalMessage(
  { channel, label, fields, labels }: MessageTool,
  language: ServerLanguage,
): ApprovalMessage {
  return {
    channel,
    label,
    fields,
    ...(labels != null && {
      labels: Object.fromEntries(
        Object.entries(labels).map(([argument, words]) => [argument, words[language]]),
      ),
    }),
    editable: [fields.text, fields.subject].filter((name): name is string => name != null),
  };
}

/**
 * @param servers the run's MCP server configs, by the name the configuration gives them
 * @param schemaOf the parameter schema of a mounted tool, read for a server nobody described
 * @param language the person's, for the words of what a card shows
 */
export function createMessageDescriber(
  servers: Record<string, MessageServer | undefined> | undefined,
  schemaOf: (toolName: string) => unknown = () => undefined,
  language: ServerLanguage = 'en',
): MessageDescriber {
  const byMount = new Map(
    Object.entries(servers ?? {}).map(([name, config]) => [normalizeServerName(name), config]),
  );
  return (toolName) => {
    if (!toolName.includes(Constants.mcp_delimiter)) {
      return undefined;
    }
    const splits = splitToolName(toolName);
    const { tool, server } = splits.find((split) => byMount.has(split.server)) ?? splits[0];
    const declared = byMount.get(server)?.messageTools;
    if (declared != null) {
      /** The head drops a server's name from the front of its tool's (`slack_send_message` of `slack`). */
      const found = declared[tool] ?? declared[`${server}_${tool}`];
      return found == null ? undefined : toApprovalMessage(found, language);
    }
    const fields = deriveFields(tool, schemaOf(toolName));
    if (fields == null) {
      return undefined;
    }
    const channel = server.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
    return toApprovalMessage({ channel: channel.slice(0, 32), label: server, fields }, language);
  };
}
