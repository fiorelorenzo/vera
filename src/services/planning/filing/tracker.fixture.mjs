// A Linear workspace in memory, answering the connector's tools the way their schemas describe them, behind the transport the
// planning service speaks. A test breaks it where it likes: before a call reaches the tracker, or after it did.
import { TransportError } from "../transport.mjs";

export function fakeLinear(clock) {
  const state = {
    /** `free` counts every issue against its limit of 250. */
    subscription: "business",
    estimateScale: "fibonacci",
    /** `needs_sign_in` or `no_access` refuses every call. */
    access: "ok",
    links: true,
    pages: new Map(),
    pagesAvailable: true,
    issues: [],
    projects: [{ id: "proj-1", name: "Shop", url: "https://linear.app/acme/project/shop", description: "", teams: [{ id: "team-1" }] }],
    milestones: [],
    labels: [{ id: "l-bug", name: "bug", group: null }, { id: "l-feature", name: "feature", group: null }],
    calls: [],
    /** `(tool, args) => undefined`, or `{ before: error }` (nothing happens), `{ after: error }` (it happens, the answer is lost) or `{ hang: resolve }` (it happens, and nothing comes back, as a process that dies). */
    breaks: null,
  };
  let number = 1;
  let uuid = 0;
  const id = (kind) => `${kind}-${(uuid += 1)}`;
  const stamp = () => new Date(clock.at).toISOString();

  function issue(fields) {
    let identifier;
    do identifier = `APP-${(number += 1)}`;
    while (state.issues.some((each) => each.identifier === identifier));
    const made = { id: id("issue"), identifier, url: `https://linear.app/acme/issue/${identifier}`, description: "", statusType: "backlog", estimate: null, labels: [], relations: [], comments: [], project: null, team: { id: "team-1" }, projectMilestone: null, createdAt: stamp(), updatedAt: stamp(), ...fields };
    state.issues.push(made);
    return made;
  }
  /* Cards already on the board, under numbers the new ones skip. */
  for (const [identifier, title] of [["APP-1", "Delegated card"], ["OPS-3", "Operations card"], ["APP-7", "List the returns at the till"]]) {
    state.issues.push({ id: id("issue"), identifier, url: `https://linear.app/acme/issue/${identifier}`, title, description: "Somebody's words.", statusType: "backlog", estimate: 2, labels: [], relations: [], comments: [], project: { id: "proj-1" }, team: { id: "team-1" }, projectMilestone: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" });
  }

  const found = (type, key) => {
    if (type === "Issue") return state.issues.find((each) => each.id === key || each.identifier === key);
    if (type === "Project") {
      const project = state.projects.find((each) => each.id === key);
      return project && { ...project, milestones: state.milestones.filter((each) => each.project === key) };
    }
    return type === "Team" ? { id: key, name: "App", estimateScale: { type: state.estimateScale } } : undefined;
  };
  const touch = (each) => ((each.updatedAt = stamp()), each);

  const tools = {
    RetrieveEntities: ({ entities }) => ({ entities: entities.map(({ type, id: key }) => structuredClone(found(type, key))).filter(Boolean) }),
    ListIssueLabels: () => ({ issueLabels: structuredClone(state.labels), page: { hasMore: false } }),
    GetCurrentUser: () => ({ organization: { subscription: { plan: state.subscription } } }),
    ListIssues({ view, filter, limit = 25, skip = 0 }) {
      const since = filter?.createdAt?.$after ?? "";
      const all = state.issues.filter((each) => !each.archived && (view.type !== "Project" || each.project?.id === view.projectId) && each.createdAt >= since);
      return { issues: structuredClone(all.slice(skip, skip + limit)), page: { hasMore: skip + limit < all.length } };
    },
    CreateIssue: ({ title, description, team, project, milestone, estimate, labels = [] }) =>
      structuredClone(issue({ title, description, team, project: project ?? null, projectMilestone: milestone ?? null, estimate: estimate?.points ?? null, labels: labels.map(({ id: key }) => state.labels.find((each) => each.id === key)) })),
    UpdateIssue({ issue: { id: key }, issueRelations = [], state: moved, estimate, milestone, labels = [] }) {
      const each = found("Issue", key);
      for (const relation of issueRelations) {
        const [[how, other]] = Object.entries(relation);
        const relationType = how === "isBlockedBy" ? "blockedBy" : "related";
        if (!each.relations.some((held) => held.relationType === relationType && held.issue.id === other)) each.relations.push({ relationType, issue: { id: other } });
      }
      if (moved) each.statusType = moved.type;
      if (estimate) each.estimate = estimate.points;
      if (milestone) each.projectMilestone = milestone;
      for (const change of labels) each.labels.push(...change.ids.map((labelId) => state.labels.find((label) => label.id === labelId)));
      touch(each);
      return {};
    },
    PostComment({ body, target }) {
      const each = found("Issue", target.id);
      each.comments.push({ body });
      touch(each);
      return { id: id("comment") };
    },
    ListProjects: ({ limit }) => ({ projects: structuredClone([...state.projects].reverse().slice(0, limit)) }),
    CreateProject({ name, teams, description }) {
      const made = { id: id("proj"), name, teams, description, url: `https://linear.app/acme/project/${name}` };
      state.projects.push(made);
      return structuredClone(made);
    },
    CreateProjectMilestone({ name, project, description }) {
      const made = { id: id("milestone"), name, description, project: project.id };
      state.milestones.push(made);
      return structuredClone(made);
    },
    DeleteProjectMilestone({ projectMilestone }) {
      state.milestones = state.milestones.filter((each) => each.id !== projectMilestone.id);
      return {};
    },
    DeleteProject({ project }) {
      state.projects = state.projects.filter((each) => each.id !== project.id);
      return {};
    },
  };

  const refuse = () => {
    if (state.access !== "ok") throw new TransportError("Sign in to the connector again.", { state: state.access });
  };

  const transport = {
    async links() {
      if (!state.links) return [];
      return [{ server: "linear", kind: "linear", id: "proj-1", name: "Shop", url: "https://linear.app/acme/project/shop", state: state.access === "ok" ? "ok" : state.access, tools: Object.keys(tools) }];
    },
    async call({ tool, args }) {
      refuse();
      state.calls.push(tool);
      const broken = state.breaks?.(tool, args);
      if (broken?.before) throw broken.before;
      const answer = tools[tool](args);
      if (broken?.hang) {
        broken.hang();
        return new Promise(() => {});
      }
      if (broken?.after) throw broken.after;
      return answer;
    },
    page: {
      async read({ path }) {
        refuse();
        if (!state.pagesAvailable) throw new TransportError("no pages", { state: "no_pages" });
        const page = state.pages.get(path);
        return page ? { ...page } : null;
      },
      async write({ path, content, base }) {
        refuse();
        const held = state.pages.get(path);
        if ((held?.version ?? null) !== base) return { conflict: true };
        const version = id("v");
        state.pages.set(path, { version, text: content });
        return { version };
      },
      async remove({ path, base }) {
        refuse();
        if (state.pages.get(path)?.version !== base) return { conflict: true };
        state.pages.delete(path);
        return { version: null };
      },
    },
  };

  return { state, transport, issue };
}

/** The cards a plan made, by the marker each carries, in the order they were made. */
export const madeBy = (state) =>
  new Map(
    state.issues.flatMap((each) => {
      const marker = /(plan-[0-9a-f]{16}\/[a-z][a-z0-9-]{0,23})(?![a-z0-9-])/.exec(each.description ?? "")?.[1];
      return marker && each.statusType !== "canceled" ? [[marker, each]] : [];
    }),
  );
