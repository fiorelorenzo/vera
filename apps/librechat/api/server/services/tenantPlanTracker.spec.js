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

const PLAN = 'plan-0123456789abcdef';
/** The linked project `p1` with its team, and what else a person's Linear holds. */
const WORKSPACE = {
  Project: {
    p1: { id: 'p1', teams: [{ id: 't1' }], description: '' },
    p9: { id: 'p9', description: 'Payroll' },
    made: { id: 'made', description: `https://vera.example.test#${PLAN}/plan` },
  },
  Issue: {
    theirs: { id: 'theirs', project: { id: 'p1' }, description: 'Words.' },
    far: { id: 'far', project: { id: 'p9' }, description: 'Words.' },
    ours: { id: 'ours', project: { id: 'p1' }, description: `#${PLAN}/c1` },
  },
  ProjectMilestone: { m9: { id: 'm9', project: { id: 'p1' }, description: 'Theirs' } },
};
const CARD = {
  title: 'Start a return',
  description: `#${PLAN}/c1`,
  team: { id: 't1' },
  project: { id: 'p1' },
  state: { type: 'backlog' },
};

function tracker({ ended = false, denied = [], reply = answer({ issues: [] }), off = [] } = {}) {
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
    getLinks: async () => [LINK],
    trackerServers: () => new Map([['linear-acme', { kind: 'linear' }]]),
    connectionOf: async () => ({
      tools: new Set([
        'ListIssues',
        'CreateIssue',
        'UpdateIssue',
        'PostComment',
        'DeleteProject',
        'DeleteProjectMilestone',
        'DeleteIssue',
        'executeWrite',
      ]),
      call: async (tool, args) => {
        if (denied.includes(tool)) {
          throw Object.assign(new Error(`${tool} is not allowed`), { state: 'denied' });
        }
        if (tool === 'RetrieveEntities') {
          const [{ type, id }] = args.entities;
          return answer({ entities: [WORKSPACE[type]?.[id]].filter(Boolean) });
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
    offForVoice: async (_user, voice) => (voice === 'chat' ? new Set(off) : undefined),
  });
  const ask = (body) =>
    handle(parseRequest({ userId: ADA, email: EMAILS[ADA], project: PROJECT, ...body }));
  const use = (tool, more = {}) =>
    ask({
      op: 'call',
      server: 'linear-acme',
      id: 'p1',
      tool,
      plan: PLAN,
      args: tool === 'CreateIssue' ? CARD : { view: { type: 'Project', projectId: 'p1' } },
      ...more,
    });
  return { ask, use, calls };
}

beforeEach(() => mockList.mockReset());

it('lists the linked trackers with the tools a plan may use, the denied one left out', async () => {
  const { body } = await tracker({ denied: ['CreateIssue'] }).ask({ op: 'links' });
  expect(body.links[0].tools).toEqual(
    expect.arrayContaining(['ListIssues', 'UpdateIssue', 'PostComment']),
  );
  expect(body.links[0].tools).not.toContain('CreateIssue');
  expect(body.links[0].tools).not.toContain('DeleteIssue');
});

it('answers nobody whose address is not theirs or whose access ended', async () => {
  const other = await tracker().ask({ op: 'links', email: 'eve@example.com' });
  expect([other.status, other.body.state]).toEqual([404, 'no_access']);
  const gone = await tracker({ ended: true }).use('ListIssues');
  expect(gone.status).toBe(404);
});

it('neither reads nor writes a tracker the person turned off for the voice of the plan', async () => {
  const { ask, use, calls } = tracker({ off: ['linear-acme'] });
  const { body } = await ask({ op: 'links', voice: 'chat' });
  expect(body.links).toEqual([expect.objectContaining({ state: 'no_access' })]);
  expect((await use('ListIssues', { voice: 'chat' })).body.state).toBe('no_access');
  expect(calls).not.toHaveBeenCalled();
  /* Another voice is another agent, and keeps its own tools. */
  expect((await use('ListIssues', { voice: 'ops' })).status).toBe(200);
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

it('binds what is written to the linked project and to what the plan made', async () => {
  const it_ = tracker({ reply: answer({}) });
  const status = async (tool, args) => (await it_.use(tool, { args })).status;
  const elsewhere = [
    ['CreateIssue', { ...CARD, project: { id: 'p9' } }],
    ['CreateIssue', { ...CARD, state: { type: 'unstarted' } }],
    ['CreateIssue', { ...CARD, delegate: { id: 'agent' } }],
    ['UpdateIssue', { issue: { id: 'far' }, estimate: { points: 1 } }],
    ['UpdateIssue', { issue: { id: 'theirs' }, description: 'Replaced.' }],
    ['UpdateIssue', { issue: { id: 'theirs' }, state: { type: 'canceled' } }],
    ['UpdateIssue', { issue: { id: 'ours' }, issueRelations: [{ isRelatedTo: 'far' }] }],
    ['PostComment', { body: 'x', target: { type: 'Issue', id: 'far' } }],
    ['UpdateIssue', { issue: { id: 'theirs' }, labels: { type: 'remove', ids: [] } }],
    ['UpdateIssue', { issue: { id: 'theirs' }, issueRelations: { isRelatedTo: 'far' } }],
    ['DeleteProject', { project: { id: 'p1' } }],
    ['DeleteProject', { project: { id: 'p9' } }],
    ['DeleteProjectMilestone', { projectMilestone: { id: 'm9' } }],
    ['ListIssues', { view: { type: 'Project', projectId: 'p9' } }],
    ['ListIssues', { view: { type: 'All' } }],
  ];
  for (const [tool, args] of elsewhere) {
    expect([tool, args, await status(tool, args)]).toEqual([tool, args, 403]);
  }
  expect(it_.calls).not.toHaveBeenCalled();
  expect(await status('CreateIssue', CARD)).toBe(200);
  expect(await status('UpdateIssue', { issue: { id: 'ours' }, state: { type: 'canceled' } })).toBe(
    200,
  );
  expect(await status('PostComment', { body: 'x', target: { type: 'Issue', id: 'theirs' } })).toBe(
    200,
  );
  expect(await status('DeleteProject', { project: { id: 'made' } })).toBe(200);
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
    offForVoice: async () => undefined,
    getUser: async () => ({ email: EMAILS[ADA] }),
    contextOf: async () => ({ req: { user: { id: ADA } }, setup: {} }),
    getProject: async () => ({
      user: ADA,
      trackerLinks: [{ server: 'atl', kind: 'jira', id: 'SHOP', name: 'Shop' }],
    }),
    trackerServers: () => new Map([['atl', { kind: 'jira' }]]),
    connectionOf: async () => ({
      tools: new Set(['executeWrite', 'editJiraIssue']),
      call: async () => answer({}),
      denied: async () => false,
    }),
    isGuest: () => false,
  });
  const run = (
    name,
    inputs = { linkType: 'Blocks', inwardIssue: 'SHOP-1', outwardIssue: 'SHOP-2' },
  ) =>
    jira(
      parseRequest({
        op: 'call',
        userId: ADA,
        email: EMAILS[ADA],
        project: PROJECT,
        server: 'atl',
        id: 'SHOP',
        tool: 'executeWrite',
        plan: PLAN,
        args: { name, cloudId: undefined, inputs },
      }),
    );
  expect((await run('deleteJiraIssue')).body.state).toBe('denied');
  expect((await run('createJiraIssueLink')).status).toBe(200);
  const across = { linkType: 'Blocks', inwardIssue: 'SHOP-1', outwardIssue: 'PAY-2' };
  expect((await run('createJiraIssueLink', across)).body.state).toBe('denied');
  const edit = (fields) =>
    jira(
      parseRequest({
        op: 'call',
        userId: ADA,
        email: EMAILS[ADA],
        project: PROJECT,
        server: 'atl',
        id: 'SHOP',
        tool: 'editJiraIssue',
        plan: PLAN,
        args: { issueIdOrKey: 'SHOP-1', fields },
      }),
    );
  expect((await edit({ labels: ['web'] })).status).toBe(200);
  expect((await edit({ parent: { key: 'PAY-1' } })).body.state).toBe('denied');
  expect((await edit({ labels: [`vera-${PLAN}`] })).body.state).toBe('denied');
  expect((await edit({ labels: 'web' })).body.state).toBe('denied');
});
