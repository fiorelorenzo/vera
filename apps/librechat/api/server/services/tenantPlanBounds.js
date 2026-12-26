/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/planning.md, "Whose access", in the Vera repo.
 *
 * What the planning service may ask of a person's connector is what filing and reading a plan needs, on the tracker project
 * the plan's Vera project links: each tool in the shapes the service uses, every id it names inside that project or marked as
 * the plan's own, and nothing deleted that the plan did not make. A card carries its plan's marker (`plan-…/c1`) in its text
 * on Linear and the label `vera-plan-…` on Jira.
 */
const PLAN_ID = /^plan-[0-9a-f]{16}$/;
const POINTS = new Set(['story points', 'story point estimate']);
const MOST_KNOWN = 1000;
const KNOWN_MS = 5 * 60_000;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value, keys) =>
  isObject(value) && Object.keys(value).every((key) => keys.includes(key));
const listOf = (value) => [value, value?.items, value?.nodes].find(Array.isArray) ?? [];
/** A list argument left out, or really a list: anything else would pass every per-item check unread. */
const listed = (value) => value === undefined || Array.isArray(value);

/**
 * @param {object} deps
 * @param {(raw: unknown) => object | null} deps.dataOf - what a tool answered, or null where it refused.
 * @param {() => number} [deps.now]
 * @returns `refused({ userId, link, tool, args, plan, call })`: why a call is not one a plan makes there, or null.
 */
function createPlanBounds({ dataOf, now = Date.now }) {
  /** `userId|server|container|what` -> `{ at, value }`: what was found inside the linked project, for a few minutes. */
  const known = new Map();

  async function remembered(key, read) {
    const held = known.get(key);
    if (held && now() - held.at < KNOWN_MS) {
      return held.value;
    }
    const value = await read();
    if (value) {
      if (known.size >= MOST_KNOWN) {
        known.clear();
      }
      known.set(key, { at: now(), value });
    }
    return value;
  }

  async function linear({ userId, link, tool, args, plan, call }) {
    const at = `${userId}|${link.server}|${link.id}`;
    const marked = (text, rest = '') =>
      PLAN_ID.test(plan ?? '') && String(text ?? '').includes(`${plan}/${rest}`);

    async function retrieve(type, id, select) {
      if (typeof id !== 'string' || id === '') {
        return null;
      }
      const data = dataOf(
        await call('RetrieveEntities', {
          entities: [{ type, id }],
          selectByType: { [type]: { select } },
        }),
      );
      const [first] = listOf(data?.entities ?? data?.results ?? data);
      const entity = first?.entity ?? first ?? data;
      return entity?.id || entity?.identifier ? entity : null;
    }

    const teams = () =>
      remembered(`${at}|teams`, async () => {
        const project = await retrieve('Project', link.id, { teams: true });
        const ids = listOf(project?.teams).map((team) => team.id);
        return ids.length ? new Set(ids) : null;
      });
    const ofTeams = async (id) => Boolean((await teams())?.has(id));
    const project = async (id) =>
      id === link.id ||
      Boolean(
        await remembered(`${at}|project|${id}`, async () =>
          marked((await retrieve('Project', id, { description: true }))?.description, 'plan'),
        ),
      );
    const issue = async (id) =>
      Boolean(
        await remembered(`${at}|issue|${id}`, async () => {
          const found = await retrieve('Issue', id, {
            identifier: true,
            project: true,
            description: true,
          });
          return (
            Boolean(found) && (marked(found.description) || (await project(found.project?.id)))
          );
        }),
      );
    const ours = async (id) =>
      marked((await retrieve('Issue', id, { identifier: true, description: true }))?.description);
    const milestone = async (id) => {
      const found = await retrieve('ProjectMilestone', id, { project: true, description: true });
      return found && (await project(found.project?.id)) ? found : null;
    };
    const every = async (items, test) => {
      for (const item of items) {
        if (!(await test(item))) {
          return false;
        }
      }
      return true;
    };

    const rules = {
      GetCurrentUser: () => true,
      list_issues: () => args.project === link.id,
      list_milestones: () => args.project === link.id,
      list_issue_labels: async () => args.team === undefined || ofTeams(args.team),
      ListIssueLabels: async () => args.view?.type === 'Workspace' || ofTeams(args.view?.team?.id),
      ListProjects: async () => args.view?.type === 'Team' && ofTeams(args.view.teamId),
      RetrieveEntities: async () => {
        const [entity, second] = listOf(args.entities);
        if (!entity || second) {
          return false;
        }
        if (entity.type === 'Team') {
          return ofTeams(entity.id);
        }
        /* A project says whether it is the plan's own only when read: the linked one and marked ones answer. */
        if (entity.type === 'Project') {
          return project(entity.id);
        }
        return entity.type === 'Issue';
      },
      ListIssues: async () => {
        const { view = {} } = args;
        if (view.type === 'Project') {
          return project(view.projectId);
        }
        if (view.type === 'ProjectMilestone') {
          return Boolean(await milestone(view.projectMilestoneId));
        }
        /* The whole workspace only for what was made since a filing began, or to count its issues. */
        return (
          view.type === 'All' &&
          (args.filter?.createdAt !== undefined || only(args.select, ['identifier']))
        );
      },
      CreateIssue: async () =>
        only(args, [
          'title',
          'description',
          'team',
          'project',
          'milestone',
          'estimate',
          'labels',
          'state',
        ]) &&
        args.state?.type === 'backlog' &&
        marked(args.description) &&
        (await ofTeams(args.team?.id)) &&
        (await project(args.project?.id)) &&
        (args.milestone === undefined || Boolean(await milestone(args.milestone?.id))),
      UpdateIssue: async () =>
        only(args, ['issue', 'issueRelations', 'state', 'estimate', 'milestone', 'labels']) &&
        (await issue(args.issue?.id)) &&
        (args.state === undefined ||
          (args.state?.type === 'canceled' && (await ours(args.issue.id)))) &&
        listed(args.labels) &&
        listed(args.issueRelations) &&
        listOf(args.labels).every((each) => each.type === 'add') &&
        (args.milestone === undefined || Boolean(await milestone(args.milestone?.id))) &&
        every(
          listOf(args.issueRelations),
          (relation) =>
            only(relation, ['isBlockedBy', 'isRelatedTo']) && every(Object.values(relation), issue),
        ),
      PostComment: async () =>
        only(args, ['body', 'target']) && args.target?.type === 'Issue' && issue(args.target.id),
      CreateProject: async () =>
        only(args, ['name', 'teams', 'description']) &&
        marked(args.description, 'plan') &&
        Array.isArray(args.teams) &&
        args.teams.length > 0 &&
        every(listOf(args.teams), (team) => ofTeams(team.id)),
      CreateProjectMilestone: async () =>
        only(args, ['name', 'project', 'description']) && project(args.project?.id),
      DeleteProjectMilestone: async () =>
        marked((await milestone(args.projectMilestone?.id))?.description),
      DeleteProject: async () =>
        args.project?.id !== link.id &&
        marked(
          (await retrieve('Project', args.project?.id, { description: true }))?.description,
          'plan',
        ),
    };
    return Object.hasOwn(rules, tool) && (await rules[tool]());
  }

  async function jira({ link, tool, args, plan, call }) {
    const inProject = (key) => new RegExp(`^${link.id}-\\d+$`).test(key ?? '');
    const label = PLAN_ID.test(plan ?? '') ? `vera-${plan}` : null;
    const labelsOn = async (key) => {
      const data = dataOf(
        await call('getJiraIssue', { cloudId: link.site, issueIdOrKey: key, fields: ['labels'] }),
      );
      return listOf((data?.data ?? data)?.fields?.labels);
    };
    const labelled = async (key) =>
      Boolean(label) && typeof key === 'string' && (await labelsOn(key)).includes(label);
    /* One of this plan's may have been moved to another project: its label still says whose it is. */
    const reaches = async (key) => inProject(key) || labelled(key);
    const keepsMarks = async (key, labels) => {
      const marks = labels.filter((name) => String(name).startsWith('vera-'));
      if (!marks.length) {
        return true;
      }
      const held = await labelsOn(key);
      return marks.every((name) => held.includes(name));
    };
    const points = (fields) =>
      fields === undefined ||
      (isObject(fields) && Object.keys(fields).every((name) => POINTS.has(name.toLowerCase())));
    const jql = [
      new RegExp(
        `^project = "${link.id}" AND \\(statusCategory != Done OR updated >= -\\d+d\\) ORDER BY statusCategory ASC, updated DESC$`,
      ),
      /^labels = "vera-plan-[0-9a-f]{16}" ORDER BY created ASC$/,
      new RegExp(`^parent = "${link.id}-\\d+" ORDER BY created ASC$`),
    ];
    const operations = {
      listJiraProjectIssueTypesMetadata: (inputs) => inputs.projectIdOrKey === link.id,
      getJiraIssueTypeMetaWithFields: (inputs) => inputs.projectIdOrKey === link.id,
      listJiraIssueTransitions: (inputs) => reaches(inputs.issueIdOrKey),
      createJiraIssueLink: async (inputs) =>
        only(inputs, ['linkType', 'inwardIssue', 'outwardIssue']) &&
        ['Blocks', 'Relates'].includes(inputs.linkType) &&
        (await reaches(inputs.inwardIssue)) &&
        reaches(inputs.outwardIssue),
    };
    const generic = (writes) => () =>
      only(args, ['name', 'cloudId', 'inputs']) &&
      Object.hasOwn(operations, args.name ?? '') &&
      (args.name === 'createJiraIssueLink') === writes &&
      isObject(args.inputs) &&
      operations[args.name](args.inputs);
    const rules = {
      searchJiraIssuesUsingJql: () => jql.some((shape) => shape.test(args.jql ?? '')),
      /* Reading an issue the person can read says nothing they could not: the plan checks where it is before writing. */
      getJiraIssue: () => true,
      listJiraIssueComments: () => true,
      createJiraIssue: () =>
        only(args, [
          'cloudId',
          'projectKey',
          'issueType',
          'summary',
          'description',
          'labels',
          'parent',
          'additional_fields',
        ]) &&
        args.projectKey === link.id &&
        Boolean(label) &&
        Array.isArray(args.labels) &&
        args.labels.includes(label) &&
        (args.parent === undefined || inProject(args.parent)) &&
        points(args.additional_fields),
      editJiraIssue: async () =>
        only(args, ['cloudId', 'issueIdOrKey', 'fields', 'additional_fields']) &&
        (args.fields === undefined || only(args.fields, ['labels', 'parent'])) &&
        (args.fields?.parent === undefined || inProject(args.fields.parent?.key)) &&
        listed(args.fields?.labels) &&
        points(args.additional_fields) &&
        (await reaches(args.issueIdOrKey)) &&
        /* A plan's label says an issue is the plan's to move: an edit never gives it to one that lacks it. */
        keepsMarks(args.issueIdOrKey, args.fields?.labels ?? []),
      addOrEditJiraIssueComment: () =>
        only(args, ['cloudId', 'issueIdOrKey', 'commentBody']) && reaches(args.issueIdOrKey),
      /* Only an issue the plan made changes status. */
      transitionJiraIssue: () =>
        only(args, ['cloudId', 'issueIdOrKey', 'transitionId']) && labelled(args.issueIdOrKey),
      executeRead: generic(false),
      executeWrite: generic(true),
    };
    if (args.cloudId !== link.site || !/^[A-Z][A-Z0-9_]{0,31}$/.test(link.id)) {
      return false;
    }
    return Object.hasOwn(rules, tool) && (await rules[tool]());
  }

  const checks = { linear, jira };

  return async function refused(request) {
    const check = checks[request.link.kind];
    const allowed = check && (await check(request));
    return allowed ? null : `a plan does not make that call of ${request.tool} there`;
  };
}

module.exports = { createPlanBounds };
