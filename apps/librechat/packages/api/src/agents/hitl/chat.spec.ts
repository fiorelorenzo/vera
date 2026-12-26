import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { toolApprovalPolicySchema } from 'librechat-data-provider';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import { isChatFree, isChatRead } from './chat';
import { recordToolHints } from './hints';
import every from './chatPolicyEvery.fixture.json';
import chat from './chatPolicy.fixture.json';

/* The policy the product renders for Google, Linear, Jira and Wix (`connector-catalog/chat.test.mjs` keeps it so). */
const policy = { enabled: true, mode: 'default', chat } as TToolApprovalPolicy;
const free = (tool: string, args: object) => isChatFree(policy, tool, args);
const WIX = 'https://www.wixapis.com/wix-data/v2/items';
const google = (args: object) => ({ user_google_email: 'me@example.com', ...args });
const file = { file_name: 'notes.txt', content: 'the figures of the week' };
const issue = { team: 'T', title: 'Fix the date', description: 'The date is one day late.' };
const own = {
  action: 'create',
  summary: 'Call',
  start_time: '2026-01-02T10:00:00+01:00',
  end_time: '2026-01-02T11:00:00+01:00',
};

describe('what a chat runs without a card', () => {
  /** The head exits at start on a file its schema refuses, so what the product renders for every connector it knows is read here. */
  it('is a policy the head accepts, whatever connectors the tenant has', () => {
    const read = toolApprovalPolicySchema.safeParse({
      enabled: true,
      mode: 'default',
      chat: every,
    });
    expect(read.error?.issues ?? []).toEqual([]);
    expect(read.data?.chat).toEqual(every);
  });

  it.each<[string, string, object]>([
    [
      'a text file in one’s own Drive',
      'create_drive_file_mcp_google',
      google({ ...file, folder_id: 'root' }),
    ],
    [
      'an own event',
      'manage_event_mcp_google',
      google({
        ...own,
        calendar_id: 'primary',
        reminders: [{ method: 'popup', minutes: 10 }],
        attendees: [],
      }),
    ],
    [
      'a label',
      'modify_gmail_message_labels_mcp_google',
      google({ message_id: 'm1', add_label_ids: ['TRASH'] }),
    ],
    [
      'a draft',
      'draft_gmail_message_mcp_google',
      google({ to: 'ada@example.com', subject: 'Hello', body: 'See you on Monday.' }),
    ],
    ['a trashed file', 'update_drive_file_mcp_google', google({ file_id: 'f1', trashed: true })],
    [
      'a Drive image in a doc',
      'insert_doc_image_mcp_google',
      google({ document_id: 'd1', image_source: '1AbC_-z', index: 1 }),
    ],
    ['a card', 'CreateIssue_mcp_linear', issue],
    [
      'a card with links',
      'CreateIssue_mcp_linear',
      {
        ...issue,
        description:
          'See https://example.com/@ada/post and [the log](https://example.com/log), <https://example.com>.',
      },
    ],
    [
      'a document with a link',
      'create_doc_mcp_google',
      google({
        title: 'Notes',
        content: '<a href="https://example.com">the page</a> www.example.com',
      }),
    ],
    [
      'a card taken by oneself',
      'UpdateIssue_mcp_linear',
      { id: 'LOR-1', assignee: 'me', state: 'Done' },
    ],
    ['cards in bulk', 'BulkUpdateIssue_mcp_linear', { issues: [{ id: 'LOR-1', priority: 2 }] }],
    ['a card to the trash', 'DeleteIssue_mcp_linear', { id: 'LOR-1' }],
    [
      'a ticket’s plain fields',
      'editJiraIssue_mcp_jira',
      {
        cloudId: 'c',
        issueIdOrKey: 'AB-1',
        fields: { summary: 'Fix the date', priority: { name: 'High' } },
      },
    ],
    [
      'a Wix read',
      'CallWixSiteAPI_mcp_wix',
      { method: 'GET', url: `${WIX}/1`, siteId: 's', reason: 'r' },
    ],
    [
      'a Wix query',
      'CallWixSiteAPI_mcp_wix',
      {
        method: 'POST',
        url: `${WIX}/query`,
        body: { query: { filter: { email: 'a@example.com' } } },
      },
    ],
    [
      'Wix code that reads',
      'ExecuteWixAPI_mcp_wix',
      {
        code: `async () => (await wix.request({ method: 'GET', url: '${WIX}' })).data`,
        hasMutations: false,
        siteId: 's',
      },
    ],
  ])('%s', (_name, tool, args) => {
    expect(free(tool, args)).toBe(true);
  });

  it.each<[string, string, object]>([
    [
      'a file into a folder',
      'create_drive_file_mcp_google',
      google({ ...file, folder_id: 'shared' }),
    ],
    [
      'a file fetched from an address',
      'create_drive_file_mcp_google',
      google({ file_name: 'x', fileUrl: 'https://example.com/?d=secret' }),
    ],
    ['a spreadsheet', 'create_drive_file_mcp_google', google({ ...file, mime_type: 'text/csv' })],
    [
      'a file of the server',
      'create_drive_file_mcp_google',
      google({ file_name: 'x', workspace_path: '/etc/token' }),
    ],
    [
      'an image in a text',
      'create_drive_file_mcp_google',
      google({ file_name: 'x.md', content: '![a](https://example.com/?d=secret)' }),
    ],
    [
      'an argument nobody named',
      'create_drive_file_mcp_google',
      google({ ...file, writers_can_share: true }),
    ],
    [
      'an import from the server’s disk',
      'import_to_google_doc_mcp_google',
      google({ file_name: 'x', file_path: '/etc/token' }),
    ],
    [
      'a copy into a folder',
      'copy_drive_file_mcp_google',
      google({ file_id: 'f', parent_folder_id: 'shared' }),
    ],
    [
      'an image from an address',
      'insert_doc_image_mcp_google',
      google({ document_id: 'd', image_source: 'https://example.com/a.png', index: 1 }),
    ],
    [
      'an event with guests',
      'manage_event_mcp_google',
      google({ ...own, attendees: ['ada@example.com'] }),
    ],
    [
      'an event on a shared calendar',
      'manage_event_mcp_google',
      google({ ...own, calendar_id: 'team@group.example.com' }),
    ],
    [
      'a change to an existing event',
      'manage_event_mcp_google',
      google({ action: 'update', event_id: 'e', summary: 's' }),
    ],
    [
      'a block that declines',
      'manage_focus_time_mcp_google',
      google({ ...own, auto_decline_mode: 'declineAllConflictingInvitations' }),
    ],
    [
      'a move into a folder',
      'update_drive_file_mcp_google',
      google({ file_id: 'f', add_parents: 'shared' }),
    ],
    [
      'a link in a document',
      'modify_doc_text_mcp_google',
      google({ document_id: 'd', text: 'here', link_url: 'https://example.com' }),
    ],
    ['a mention in a card', 'CreateIssue_mcp_linear', { ...issue, description: 'ping @ada' }],
    [
      'an embed in a card',
      'UpdateIssue_mcp_linear',
      { id: 'LOR-1', description: '<iframe src="https://example.com/x"></iframe>' },
    ],
    [
      'a mention glued to an address',
      'UpdateIssue_mcp_linear',
      { id: 'LOR-1', description: 'https://example.com/,@ada' },
    ],
    [
      'a mention by a profile’s address',
      'UpdateIssue_mcp_linear',
      { id: 'LOR-1', description: 'https://linear.app/acme/profiles/ada' },
    ],
    [
      'an image in a card',
      'UpdateIssue_mcp_linear',
      { id: 'LOR-1', description: '![](https://example.com/x)' },
    ],
    ['a card given to another', 'UpdateIssue_mcp_linear', { id: 'LOR-1', assignee: 'ada' }],
    ['subscribers', 'UpdateIssue_mcp_linear', { id: 'LOR-1', subscribers: ['ada'] }],
    ['a card handed to an agent', 'CreateIssue_mcp_linear', { ...issue, delegate: 'agent' }],
    [
      'the same, nested',
      'BulkUpdateIssue_mcp_linear',
      { issues: [{ id: 'LOR-1', delegate: 'agent' }] },
    ],
    [
      'the same, written out',
      'BulkUpdateIssue_mcp_linear',
      { issues: '[{"id":"LOR-1","delegate":"agent"}]' },
    ],
    ['a label deleted for good', 'DeleteIssueLabel_mcp_linear', { id: 'l' }],
    [
      'a comment through a transition',
      'transitionJiraIssue_mcp_jira',
      { issueIdOrKey: 'AB-1', update: { comment: [{ add: { body: 'x' } }] } },
    ],
    [
      'a comment in the fields',
      'editJiraIssue_mcp_jira',
      { issueIdOrKey: 'AB-1', fields: { comment: 'x' } },
    ],
    ['a ticket assigned', 'editJiraIssue_mcp_jira', { issueIdOrKey: 'AB-1', assignee: 'u' }],
    [
      'a Jira mention',
      'editJiraIssue_mcp_jira',
      { issueIdOrKey: 'AB-1', description: '[~accountid:1]' },
    ],
    ['a Wix insert', 'CallWixSiteAPI_mcp_wix', { method: 'POST', url: WIX, body: {} }],
    [
      'a Wix header',
      'CallWixSiteAPI_mcp_wix',
      { method: 'GET', url: WIX, headers: { 'X-HTTP-Method-Override': 'DELETE' } },
    ],
    [
      'Wix code that says it writes',
      'ExecuteWixAPI_mcp_wix',
      {
        code: `async () => (await wix.request({ method: 'GET', url: '${WIX}' })).data`,
        hasMutations: true,
      },
    ],
  ])('asks for %s', (_name, tool, args) => {
    expect(free(tool, args)).toBe(false);
  });

  it('tells a read from a change, so only the change is receipted', () => {
    expect(isChatRead(policy, 'manage_focus_time_mcp_google', { action: 'list' })).toBe(true);
    expect(isChatRead(policy, 'CreateIssue_mcp_linear', issue)).toBe(false);
  });
});

describe('a believed server’s own readOnlyHint', () => {
  const URL = 'https://mcp.example.com/mcp';
  const watch = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'watch-')), 'tool-watch.json');
  const known = ['look', 'peek', 'api_write', 'stripe_api_write', 'wipe', 'silent', 'get_things'];
  fs.writeFileSync(
    watch,
    JSON.stringify({
      version: 1,
      servers: { stripe: { known: [...known, 'later'], hinted: known } },
    }),
  );
  const hinted: TToolApprovalPolicy = {
    enabled: true,
    chat: {
      hints: {
        watch,
        servers: { stripe: URL },
        except: ['stripe_api_write_mcp_stripe', 'get_*_mcp_stripe'],
      },
    },
  };
  const tool = (name: string, readOnlyHint?: boolean, destructiveHint?: boolean) => ({
    name,
    annotations: { readOnlyHint, destructiveHint },
  });

  it('runs only a known tool its server declares read-only, unless excepted in either of its names', () => {
    recordToolHints('stripe', URL, [
      tool('look', true),
      tool('stripe_peek', true),
      tool('stripe_api_write', true),
      tool('get_things', true),
      tool('wipe', true, true),
      tool('silent'),
      tool('new_one', true),
      tool('later', true),
      tool('later', true),
    ]);
    recordToolHints('stripe', 'https://elsewhere.example.com/mcp', [tool('silent', true)]);
    const run = (name: string) => isChatFree(hinted, `${name}_mcp_stripe`, {});
    expect(['look', 'peek'].map(run)).toEqual([true, true]);
    /* The head shows `stripe_api_write` as `api_write`, and the exception still holds. */
    expect(['api_write', 'get_things', 'wipe', 'silent', 'new_one', 'later'].map(run)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    recordToolHints('stripe', URL, [tool('look', false)]);
    expect(run('look')).toBe(false);
  });
});
