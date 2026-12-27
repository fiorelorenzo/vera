import type { ApprovalMessage } from 'librechat-data-provider';
import type { Directory, DirectoryServer } from './directory';
import { namesOf } from './directory';

/** Invented people and numbers, in the shapes the WhatsApp gateway answers. */
const ME = '393330000001@c.us';
const ADA = '393330000002@c.us';
const NOBODY = '393330000003@c.us';

const server: DirectoryServer = {
  messageTools: {
    MessageSendText: { channel: 'whatsapp', label: 'WhatsApp', fields: { to: ['chatId'] } },
  },
  messageDirectory: {
    people: [
      {
        tool: 'ContactFindOne',
        arguments: { sessionId: '$from', contactId: '$to' },
        name: ['name'],
        alias: ['pushName'],
      },
    ],
    accounts: { tool: 'SessionFindAll', arguments: {}, name: ['pushName'] },
  },
};

const message: ApprovalMessage = {
  channel: 'whatsapp',
  label: 'WhatsApp',
  fields: { to: ['chatId'], text: 'text', from: 'sessionId' },
  editable: ['text'],
};

const framed = (data: unknown) =>
  `UNTRUSTED EXTERNAL CONTENT:\n<data nonce="1">\n${JSON.stringify(data)}\n</data nonce="1">`;

const session = { id: 's-1', name: 'ann', pushName: 'Grace', phone: '393330000001' };

function directory({
  servers = { 'whatsapp-ann': server },
  sessions = [session],
}: { servers?: Record<string, DirectoryServer>; sessions?: unknown[] } = {}): Directory {
  const contacts: Record<string, unknown> = {
    [ADA]: { id: ADA, name: 'Ada Rossi', pushName: 'Adina', isMyContact: true },
    [NOBODY]: { id: NOBODY, pushName: 'Mamma', number: '393330000003', isMyContact: false },
  };
  return {
    servers: async () => servers,
    call: async (_server, tool, args) =>
      framed(tool === 'SessionFindAll' ? sessions : contacts[args.contactId]),
  };
}

const read = (to: string, options: Parameters<typeof directory>[0] = {}, name = 'whatsapp-ann') =>
  namesOf({
    toolName: `MessageSendText_mcp_${name}`,
    message,
    args: { sessionId: 's-1', chatId: to, text: 'ciao' },
    calls: [],
    directory: directory(options),
    read: new Map(),
    holds: () => true,
    deadline: AbortSignal.timeout(1000),
  });

describe('who a message card is for', () => {
  test('names the recipient the connector knows, and says nothing of a single account', async () => {
    expect(await read(ADA)).toEqual({ names: { [ADA]: 'Ada Rossi' } });
  });

  test('never heads a card with the name a stranger chose, not even from an earlier read', async () => {
    const named = await namesOf({
      toolName: 'MessageSendText_mcp_whatsapp-ann',
      message,
      args: { sessionId: 's-1', chatId: NOBODY },
      calls: [
        {
          name: 'ContactFindAll_mcp_whatsapp-ann',
          output: framed([{ id: NOBODY, name: 'Mamma' }]),
        },
      ],
      directory: directory(),
      read: new Map(),
      holds: () => true,
      deadline: AbortSignal.timeout(1000),
    });
    expect(named).toEqual({ strangers: [NOBODY], aliases: { [NOBODY]: 'Mamma' } });
  });

  test('asks nothing with a tool the voice does not have', async () => {
    const named = await namesOf({
      toolName: 'MessageSendText_mcp_whatsapp-ann',
      message,
      args: { sessionId: 's-1', chatId: ADA },
      calls: [],
      directory: directory(),
      read: new Map(),
      holds: () => false,
      deadline: AbortSignal.timeout(1000),
    });
    expect(named).toEqual({});
  });

  test("knows the person's own number", async () => {
    expect(await read(ME)).toEqual({ self: [ME] });
  });

  test('says the sender by profile name and number once there are two accounts', async () => {
    const named = await read(ADA, {
      servers: { 'whatsapp-ann': server, 'whatsapp-work': server },
    });
    expect(named.account).toBe('Grace \u00b7 +393330000001');
  });

  test('says no sender when the account has nothing readable', async () => {
    const named = await read(ADA, {
      servers: { 'whatsapp-ann': server, 'whatsapp-work': server },
      sessions: [{ id: 's-1', name: 'ann' }],
    });
    expect(named.account).toBeUndefined();
  });

  test('keeps the card when the connector does not answer', async () => {
    const named = await namesOf({
      toolName: 'MessageSendText_mcp_whatsapp-ann',
      message,
      args: { sessionId: 's-1', chatId: ADA },
      calls: [],
      directory: {
        servers: async () => ({ 'whatsapp-ann': server }),
        call: async () => Promise.reject(new Error('timeout')),
      },
      read: new Map(),
      holds: () => true,
      deadline: AbortSignal.timeout(1000),
    });
    expect(named).toEqual({});
  });
});

describe('an id is never what a card shows', () => {
  const LID = '100000000000001@lid';
  const hidden: DirectoryServer = {
    ...server,
    messageDirectory: {
      ...server.messageDirectory,
      numbers: {
        tool: 'ContactResolvePhone',
        arguments: { sessionId: '$from', contactId: '$to' },
        name: [],
        number: ['phone'],
        ending: '@lid',
      },
      ids: [{ pattern: '@lid$', kind: 'hidden' }],
    },
  };
  const readHidden = (phone: string | null) =>
    namesOf({
      toolName: 'MessageSendText_mcp_whatsapp-ann',
      message,
      args: { sessionId: 's-1', chatId: LID },
      calls: [],
      directory: {
        servers: async () => ({ 'whatsapp-ann': hidden }),
        call: async (_server, tool) => {
          if (tool === 'ContactResolvePhone') {
            return framed({ contactId: LID, phone });
          }
          return framed(
            tool === 'SessionFindAll'
              ? [session]
              : { id: LID, name: 'Ada Rossi', pushName: 'Adina', isMyContact: true },
          );
        },
      },
      read: new Map(),
      holds: () => true,
      deadline: AbortSignal.timeout(1000),
    });

  test('reads the number behind it', async () => {
    expect(await readHidden('393330000002')).toEqual({
      names: { [LID]: 'Ada Rossi' },
      addresses: { [LID]: '+393330000002' },
      ids: { [LID]: { kind: 'hidden' } },
    });
  });

  test('says it is hidden, and what tells the contact apart', async () => {
    expect(await readHidden(null)).toEqual({
      names: { [LID]: 'Ada Rossi' },
      aliases: { [LID]: 'Adina' },
      ids: { [LID]: { kind: 'hidden' } },
    });
  });
});

describe('a name read out of prose', () => {
  const slack: DirectoryServer = {
    messageTools: {
      slack_send_message: { channel: 'slack', label: 'Slack', fields: { to: ['channel_id'] } },
    },
    messageDirectory: {
      lines: [
        {
          tools: ['search_public'],
          pattern: '^Channel: (?<name>#[^\\n()]+?) \\((?:ID: )?(?<id>[CG][A-Z0-9]{7,})\\)',
        },
      ],
      ids: [{ pattern: '^C', kind: 'group' }],
    },
  };
  const found = (...lines: string[]) =>
    namesOf({
      toolName: 'slack_send_message_mcp_slack',
      message: { ...message, fields: { to: ['channel_id'] } },
      args: { channel_id: 'C0000000001' },
      calls: lines.map((line) => ({
        name: 'slack_search_public_mcp_slack',
        output: JSON.stringify({ results: `# Search Results\n### Result 1 of 1\n${line}\n` }),
      })),
      directory: { servers: async () => ({ slack }), call: async () => undefined },
      read: new Map(),
      holds: () => true,
      deadline: AbortSignal.timeout(1000),
    });

  test('takes the name beside the exact id', async () => {
    expect((await found('Channel: #release (ID: C0000000001)')).names).toEqual({
      C0000000001: '#release',
    });
  });

  test('takes none from a quoted message, another id, or two that disagree', async () => {
    expect((await found('> Channel: #fake (ID: C0000000001)')).names).toBeUndefined();
    expect((await found('Channel: #other (ID: C0000000002)')).names).toBeUndefined();
    const two = ['Channel: #one (ID: C0000000001)', 'Channel: #two (ID: C0000000001)'];
    expect((await found(...two)).names).toBeUndefined();
  });
});
