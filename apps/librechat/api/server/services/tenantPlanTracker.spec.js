const mockList = jest.fn();

jest.mock('@librechat/api', () => ({
  resultData: (raw) => JSON.parse(raw.content[0].text),
  listLinearProjects: (...args) => mockList(...args),
  findJiraProject: jest.fn(),
}));

const { createPlanTracker, parseRequest } = require('./tenantPlanTracker');

const ADA = 'a'.repeat(24);
const BO = 'b'.repeat(24);
const PROJECT = 'c'.repeat(24);
const EMAILS = { [ADA]: 'ada@example.com', [BO]: 'bo@example.com' };
const LINK = { server: 'linear-acme', kind: 'linear', id: 'p1', name: 'Rollout' };

const answer = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

function tracker({ ended = false, denied = [], reply = answer({ issues: [] }) } = {}) {
  const calls = jest.fn(async () => reply);
  const handle = createPlanTracker({
    getUser: async (id) => ({
      email: EMAILS[id],
      role: 'USER',
      ...(ended && { accessEndedAt: 1 }),
    }),
    contextOf: async ({ id }) => ({ req: { user: { id }, config: {} }, setup: {} }),
    getProject: async (userId) =>
      userId === ADA
        ? { user: ADA, trackerLinks: [LINK] }
        : { user: ADA, access: 'viewer', trackerLinks: undefined },
    trackerServers: () => new Map([['linear-acme', { kind: 'linear' }]]),
    connectionOf: async () => ({
      tools: new Set(['ListIssues', 'CreateIssue', 'DeleteIssue', 'executeWrite']),
      call: async (tool, args) => {
        if (denied.includes(tool)) {
          throw Object.assign(new Error(`${tool} is not allowed`), { state: 'denied' });
        }
        return calls(tool, args);
      },
      denied: async (tool) => denied.includes(tool),
    }),
    githubAvailable: () => false,
    githubCall: jest.fn(),
    projectsService: () => null,
    identityHeaders: () => ({}),
    isGuest: () => false,
  });
  const ask = (body) =>
    handle(parseRequest({ userId: ADA, email: EMAILS[ADA], project: PROJECT, ...body }));
  const use = (tool, more = {}) =>
    ask({ op: 'call', server: 'linear-acme', id: 'p1', tool, args: {}, ...more });
  return { ask, use, calls };
}

beforeEach(() => mockList.mockReset());

it('lists the linked trackers with the tools a plan may use, the denied one left out', async () => {
  const { body } = await tracker({ denied: ['CreateIssue'] }).ask({ op: 'links' });
  expect(body.links).toEqual([{ ...LINK, state: 'ok', tools: ['ListIssues'] }]);
});

it('answers nobody whose address is not theirs or whose access ended', async () => {
  const other = await tracker().ask({ op: 'links', email: 'eve@example.com' });
  expect([other.status, other.body.state]).toEqual([404, 'no_access']);
  const gone = await tracker({ ended: true }).use('ListIssues');
  expect(gone.status).toBe(404);
});

it('runs only a plan’s tools, on a link the project has', async () => {
  const it_ = tracker();
  expect((await it_.use('DeleteIssue')).body.state).toBe('denied');
  expect((await it_.use('ListIssues', { id: 'p2' })).body.state).toBe('no_access');
  expect(it_.calls).not.toHaveBeenCalled();
});

it('a member writes only on a project their own connector lists', async () => {
  const it_ = tracker();
  mockList.mockResolvedValue([{ id: 'p9' }]);
  const unseen = await it_.use('CreateIssue', { userId: BO, email: EMAILS[BO] });
  expect([unseen.status, unseen.body.state]).toEqual([404, 'no_access']);
  expect(it_.calls).not.toHaveBeenCalled();
  mockList.mockResolvedValue([{ id: 'p1' }]);
  expect((await it_.use('CreateIssue', { userId: BO, email: EMAILS[BO] })).status).toBe(200);
});

it('says why a call did not get through', async () => {
  expect((await tracker({ denied: ['CreateIssue'] }).use('CreateIssue')).body.state).toBe('denied');
  const refused = await tracker({
    reply: { isError: true, content: [{ type: 'text', text: 'Rate limit exceeded' }] },
  }).use('CreateIssue');
  expect(refused.body.state).toBe('rate_limited');
  const wrong = await tracker({
    reply: { isError: true, content: [{ type: 'text', text: 'No such label' }] },
  }).use('CreateIssue');
  expect(wrong.body).toEqual({ toolError: 'No such label' });
});

it('runs Atlassian’s generic pair only for the operations a plan uses', async () => {
  const jira = createPlanTracker({
    getUser: async () => ({ email: EMAILS[ADA] }),
    contextOf: async () => ({ req: { user: { id: ADA } }, setup: {} }),
    getProject: async () => ({
      user: ADA,
      trackerLinks: [{ server: 'atl', kind: 'jira', id: 'SHOP', name: 'Shop' }],
    }),
    trackerServers: () => new Map([['atl', { kind: 'jira' }]]),
    connectionOf: async () => ({
      tools: new Set(['executeWrite']),
      call: async () => answer({}),
      denied: async () => false,
    }),
    isGuest: () => false,
  });
  const run = (name) =>
    jira(
      parseRequest({
        op: 'call',
        userId: ADA,
        email: EMAILS[ADA],
        project: PROJECT,
        server: 'atl',
        id: 'SHOP',
        tool: 'executeWrite',
        args: { name },
      }),
    );
  expect((await run('deleteJiraIssue')).body.state).toBe('denied');
  expect((await run('createJiraIssueLink')).status).toBe(200);
});
