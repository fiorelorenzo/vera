const mockShared = new Set();
const mockConvos = new Map();

jest.mock('mongoose', () => ({}));
jest.mock('@librechat/api', () => ({ registerToolApprovalHook: jest.fn() }));
jest.mock('@librechat/data-schemas', () => ({
  logger: { error: jest.fn() },
  isSharedChatProject: async (_mongoose, id) => {
    if (id === 'down') {
      throw new Error('database is down');
    }
    return mockShared.has(id);
  },
}));
jest.mock('librechat-data-provider', () => ({ APPROVAL_SHARED_PAGE: 'shared' }));
jest.mock('~/models', () => ({ getConvo: async (_user, id) => mockConvos.get(id) ?? null }));

const { createHook, WRITES } = require('../projectPageApproval');

const SHARED = 'a'.repeat(24);
const OWN = 'b'.repeat(24);
const decide = async (context, toolInput = {}) =>
  (await createHook({ userId: 'u', ...context })({ toolInput })).decision ?? 'allow';

beforeEach(() => {
  mockShared.clear();
  mockShared.add(SHARED);
});

it('asks before a write in a shared project, and not before the same write in a personal one', async () => {
  expect(await decide({ projectId: SHARED })).toBe('ask');
  expect(await decide({ projectId: OWN })).toBe('allow');
});

it('finds the project of the chat, or the one the call names outside a project chat', async () => {
  mockConvos.set('c1', { chatProjectId: SHARED });
  expect(await decide({ conversationId: 'c1' })).toBe('ask');
  expect(await decide({ conversationId: 'c2' }, { project: SHARED })).toBe('ask');
  expect(await decide({ conversationId: 'c2' }, { project: OWN })).toBe('allow');
});

it('asks when any of the projects the call may write in is shared', async () => {
  mockConvos.set('moved', { chatProjectId: OWN });
  expect(await decide({ conversationId: 'moved' }, { project: SHARED })).toBe('ask');
  expect(await decide({ projectId: SHARED, conversationId: 'moved' })).toBe('ask');
});

it('asks when it cannot tell who reads the project', async () => {
  expect(await decide({ projectId: 'down' })).toBe('ask');
});

it('covers the three tools that put text in front of others and no read', () => {
  const matches = (tool) => new RegExp(WRITES).test(`${tool}_mcp_projects`);
  expect(['write_project_page', 'add_project_note', 'propose_brief_change'].every(matches)).toBe(
    true,
  );
  expect(['read_project_page', 'search_project_pages', 'list_projects'].some(matches)).toBe(false);
});
