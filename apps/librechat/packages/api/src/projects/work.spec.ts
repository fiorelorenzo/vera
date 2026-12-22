import { findJiraProject, listLinearProjects, readTrackerWork, trackerKind } from './work';
import type { TrackerCall, TrackerLink } from './work';

const json = (data: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

type Issue = { identifier: string; title: string; type: string; updatedAt: string };

/** A Linear that answers both generations of its tools from one list of issues. */
function linear(issues: Issue[]) {
  const row = ({ type, ...issue }: Issue) => ({
    ...issue,
    status: type,
    url: `https://linear.app/acme/issue/${issue.identifier}`,
  });
  const update = { createdAt: '2026-01-05T10:00:00Z', health: 'onTrack', body: 'On the way.' };
  const call: TrackerCall = async (tool, args) => {
    switch (tool) {
      case 'ListIssues': {
        // The shape `ListIssues` takes, which this double reads back.
        const filter = args.filter as { statusType: { $is: string[] } };
        const wanted = filter.statusType.$is;
        const found = issues.filter((issue) => wanted.includes(issue.type));
        const fenced = JSON.stringify({ totalCount: found.length, issues: found.map(row) });
        return {
          content: [{ type: 'text', text: `totalCount: ...\n\`\`\`json\n${fenced}\n\`\`\`` }],
        };
      }
      case 'list_issues':
        return json({ issues: issues.filter((issue) => issue.type === args.state).map(row) });
      case 'ListProjectUpdates':
        return json({ updates: [{ ...update, author: { name: 'Ada' } }] });
      case 'get_status_updates':
        return json({ statusUpdates: [{ ...update, user: { name: 'Ada' } }] });
      default:
        return { isError: true };
    }
  };
  return call;
}

const LINK: TrackerLink = { server: 'linear-acme', kind: 'linear', id: 'p1', name: 'Rollout' };

const issues = (): Issue[] => [
  { identifier: 'ACME-1', title: 'Price list', type: 'started', updatedAt: '2026-01-02' },
  { identifier: 'ACME-2', title: 'Old', type: 'completed', updatedAt: '2026-01-04' },
  { identifier: 'ACME-3', title: 'Dropped', type: 'canceled', updatedAt: '2026-01-04' },
  { identifier: 'ACME-4', title: 'Demo', type: 'backlog', updatedAt: '2026-01-03' },
];

describe.each([
  ['ListIssues', new Set(['ListIssues', 'ListProjects', 'ListProjectUpdates'])],
  ['list_issues', new Set(['list_issues', 'list_projects', 'get_status_updates'])],
])('open work read with %s', (_name, tools) => {
  it('is what the tracker holds open, and a closed issue is gone at the next read', async () => {
    const held = issues();
    const first = await readTrackerWork(LINK, tools, linear(held));
    expect(first.items.map((item) => item.key).sort()).toEqual(['ACME-1', 'ACME-4']);
    expect(first.items.find((item) => item.key === 'ACME-1')?.url).toBe(
      'https://linear.app/acme/issue/ACME-1',
    );
    expect(first.update).toEqual({
      at: '2026-01-05T10:00:00Z',
      author: 'Ada',
      health: 'onTrack',
      body: 'On the way.',
    });
    held[0].type = 'completed';
    const next = await readTrackerWork(LINK, tools, linear(held));
    expect(next.items.map((item) => item.key)).toEqual(['ACME-4']);
  });
});

it('fails, rather than showing nothing open, when the tracker answers with an error', async () => {
  const broken: TrackerCall = async () => ({ isError: true, content: [] });
  await expect(readTrackerWork(LINK, new Set(['ListIssues']), broken)).rejects.toThrow();
});

it('lists the Linear projects to link, past the first page', async () => {
  const all = Array.from({ length: 60 }, (_, at) => ({ id: `p${at}`, name: `Project ${at}` }));
  const call: TrackerCall = async (_tool, args) =>
    json({ projects: all.slice(args.skip as number, (args.skip as number) + 50) });
  expect(await listLinearProjects(new Set(['ListProjects']), call)).toHaveLength(60);
});

it('reads the answers Atlassian wraps in `data`', async () => {
  const call: TrackerCall = async (tool) =>
    tool === 'getAccessibleAtlassianResources'
      ? json({ data: { resources: [{ cloudId: 'c1', url: 'https://one.atlassian.net' }] } })
      : json({ data: { isLast: true, issues: [{ key: 'SHOP-1', fields: { summary: 'Fix' } }] } });
  expect(await findJiraProject('SHOP', call)).toMatchObject({ id: 'SHOP', site: 'c1' });
});

it('finds a Jira project on the site that has it and asks only for what is not done', async () => {
  const asked: string[] = [];
  const call: TrackerCall = async (tool, args) => {
    if (tool === 'getAccessibleAtlassianResources') {
      return json([
        { id: 'c1', url: 'https://one.atlassian.net' },
        { id: 'c2', url: 'https://two.atlassian.net' },
      ]);
    }
    asked.push(String(args.jql));
    const fields = { summary: 'Fix', status: { name: 'To Do' }, project: { name: 'Shop' } };
    return json({ issues: args.cloudId === 'c2' ? [{ key: 'SHOP-1', fields }] : [] });
  };
  const found = await findJiraProject('SHOP', call);
  expect(found).toEqual({
    id: 'SHOP',
    name: 'Shop',
    site: 'c2',
    url: 'https://two.atlassian.net/browse/SHOP',
  });
  const work = await readTrackerWork(
    { server: 'jira-acme', kind: 'jira', ...found! },
    new Set(),
    call,
  );
  expect(work.items[0]).toMatchObject({
    key: 'SHOP-1',
    status: 'To Do',
    url: 'https://two.atlassian.net/browse/SHOP-1',
  });
  expect(asked[asked.length - 1]).toContain('statusCategory != Done');
  expect(await findJiraProject('SHOP" OR project = "X', call)).toBeNull();
});

it('reads only the two vendors own servers', () => {
  expect(trackerKind('https://mcp.linear.app/mcp')).toBe('linear');
  expect(trackerKind('https://mcp.atlassian.com/v2/mcp')).toBe('jira');
  expect(trackerKind('https://mcp.linear.app.evil.example/mcp')).toBeNull();
  expect(trackerKind(undefined)).toBeNull();
});
