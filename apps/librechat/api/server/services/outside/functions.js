/**
 * TENANT-ONLY. Never goes upstream: see docs/outside-doors.md, "What `/mcp` serves".
 *
 * The tools an app may be offered, one list: memory, skills (and the always-on rules), projects. Every one only reads. Each asks the
 * service that already answers for that function, with the check that service makes: the memory gate (the bank filled here, never
 * named by the app), the skills service and the projects service (both told who the person is by the head's signed identity). No
 * answer carries an address, a path or a host of the installation, and nothing an upstream says of its own failure reaches the app.
 */
const { identityHeaders } = require('~/server/services/tenantIdentity');
const tenantAccess = require('~/server/services/tenantAccess');
const { fetchAgain } = require('~/server/services/relayPipe');
const { projectsService } = require('~/server/services/projectPages');

const TIMEOUT_MS = 20_000;
/** The most read of an upstream's answer. */
const UPSTREAM_MAX_BYTES = 4 * 1024 * 1024;
/** The most text one answer carries to an app. */
const TEXT_BUDGET = 40_000;
const RECALL_TEXT_BUDGET = 30_000;
const RECALL_MAX_TOKENS = 4096;
const MAX_LISTED = 200;
const MAX_DESCRIPTION = 400;
/** Whose a memory is, and what to follow unprompted: the tags the memory gate tells its own readers (`recall-answer.mjs`). */
const TELLING_TAG = /^(?:client|project|role):|^lesson$/;
/** What the projects service is told the call comes from: a program of the person's, never a voice. */
const PROJECTS_CALLER = 'outside-app';

/** A refusal the app is told in words. */
class Problem extends Error {}

const unavailable = () => new Problem('Vera could not read that now. Try again later.');

async function ask(url, init) {
  let response;
  try {
    response = await fetchAgain(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > UPSTREAM_MAX_BYTES) {
        throw unavailable();
      }
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return { status: response.status, body: text === '' ? null : JSON.parse(text) };
  } catch (error) {
    throw error instanceof Problem ? error : Object.assign(unavailable(), { cause: error });
  }
}

const cut = (value, most) => {
  const text = typeof value === 'string' ? value : '';
  return text.length > most ? `${text.slice(0, most)}…` : text;
};

/** `items` from the start for as long as their JSON stays within `budget`, and whether some were left out. */
function within(items, budget = TEXT_BUDGET) {
  const kept = [];
  let size = 0;
  for (const item of items) {
    size += JSON.stringify(item).length;
    if (size > budget) {
      return { kept, more: true };
    }
    kept.push(item);
  }
  return { kept, more: false };
}

// ----- memory, through the memory gate --------------------------------------------------------------------------------------------

/** The gate as the head reaches it, or null where the installation keeps no memory. */
function memoryGate() {
  const key = (process.env.MEMORY_GATE_KEY ?? '').trim();
  const origin = URL.parse((process.env.TENANT_MEMORY_GATE_URL ?? '').trim())?.origin;
  return origin && key !== '' ? { origin, key } : null;
}

/** The group archive's bank, as the memory page's address names it, or null without one. */
function groupBank() {
  const url = URL.parse((process.env.TENANT_GROUP_MEMORY_URL ?? '').trim());
  const last = url?.pathname.split('/').filter(Boolean).pop();
  return last ? decodeURIComponent(last) : null;
}

const day = (value) =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : undefined;

const memoryOf = (archive) => (result) => ({
  archive,
  text: typeof result?.text === 'string' ? result.text : '',
  date: day(result?.occurred_start) ?? day(result?.mentioned_at),
  tags: (Array.isArray(result?.tags) ? result.tags : []).filter((tag) => TELLING_TAG.test(tag)),
  /** Two memories that cannot both hold, not yet settled by the person. */
  conflicting: Array.isArray(result?.open_conflict_ids) ? true : undefined,
});

/** One archive's answer: `{ results }`, or `{ paused: true }` while the person has it off. */
async function recallFrom(gate, bank, query) {
  const { status, body } = await ask(
    `${gate.origin}/v1/default/banks/${encodeURIComponent(bank)}/memories/recall`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${gate.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query, budget: 'mid', max_tokens: RECALL_MAX_TOKENS }),
    },
  );
  if (status === 423) {
    return { paused: true };
  }
  /* An archive nothing was ever written to. */
  if (status === 404) {
    return { results: [] };
  }
  if (status !== 200 || !Array.isArray(body?.results)) {
    throw unavailable();
  }
  return { results: body.results };
}

async function recall(person, { query }) {
  const gate = memoryGate();
  const archives = [['yours', tenantAccess.bankOf(person)]];
  const shared = groupBank();
  if (shared) {
    archives.push(['shared', shared]);
  }
  const answers = await Promise.all(
    archives.map(async ([archive, bank]) => [archive, await recallFrom(gate, bank, query)]),
  );
  const found = answers.flatMap(([archive, { results = [] }]) => results.map(memoryOf(archive)));
  const paused = answers.filter(([, answer]) => answer.paused).map(([archive]) => archive);
  const { kept, more } = within(found, RECALL_TEXT_BUDGET);
  return { memories: kept, ...(more ? { more } : {}), ...(paused.length ? { paused } : {}) };
}

// ----- skills and rules, through the skills service ---------------------------------------------------------------------------------

function skillsService() {
  const key = (process.env.SKILLS_API_KEY ?? '').trim();
  const origin = URL.parse((process.env.TENANT_SKILLS_URL ?? '').trim())?.origin;
  return origin && key !== '' ? { origin, key } : null;
}

/** A read of the person's own library, as the person. */
async function library(person, path) {
  const service = skillsService();
  const identity = identityHeaders(person, { aud: 'skills' });
  if (Object.keys(identity).length === 0) {
    throw unavailable();
  }
  const { status, body } = await ask(`${service.origin}/v1/library${path}`, {
    headers: { authorization: `Bearer ${service.key}`, ...identity },
  });
  if (status === 404) {
    throw new Problem('There is no skill of that name.');
  }
  if (status !== 200) {
    throw unavailable();
  }
  return body;
}

async function listSkills(person, { query }) {
  const word = (query ?? '').toLowerCase();
  const { skills } = await library(person, '/skills');
  const found = (skills ?? [])
    .filter((skill) => `${skill.name} ${skill.description}`.toLowerCase().includes(word))
    .map((skill) => ({
      name: skill.name,
      description: cut(skill.description, MAX_DESCRIPTION),
      origin: skill.origin,
    }));
  const { kept, more } = within(found.slice(0, MAX_LISTED));
  return { skills: kept, ...(more || found.length > MAX_LISTED ? { more: true } : {}) };
}

async function getSkill(person, { name }) {
  const skill = await library(person, `/skills/${encodeURIComponent(name)}`);
  const body = cut(skill.body, TEXT_BUDGET);
  const { kept, more } = within(
    (skill.references ?? []).map(({ name: file, content }) => ({ name: file, content })),
    Math.max(0, TEXT_BUDGET - body.length),
  );
  return {
    name: skill.name,
    description: cut(skill.description, MAX_DESCRIPTION),
    body,
    references: kept,
    ...(more ? { more } : {}),
  };
}

async function getRules(person) {
  const { files } = await library(person, '/rules');
  const share = Math.floor(TEXT_BUDGET / 3);
  /* Named one by one: what an answer carries is chosen here, never whatever an upstream added. */
  return Object.fromEntries(
    ['profile', 'rules', 'writing'].map((name) => [name, cut(files?.[name], share)]),
  );
}

// ----- projects, through the projects service's own tools ---------------------------------------------------------------------------

/** One of the service's read tools, as the person: it narrows every call to the projects they can read. */
async function projects(person, name, args) {
  const service = projectsService();
  const identity = identityHeaders(person, { aud: 'projects', machine: PROJECTS_CALLER });
  if (Object.keys(identity).length === 0) {
    throw unavailable();
  }
  const { status, body } = await ask(`${service.url}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${service.token}`,
      'content-type': 'application/json',
      ...identity,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const text = body?.result?.content?.[0]?.text;
  if (status !== 200 || typeof text !== 'string') {
    throw unavailable();
  }
  if (body.result.isError) {
    throw /\bno such\b/.test(text)
      ? new Problem('Vera has no project or page of that name for you.')
      : unavailable();
  }
  return JSON.parse(text);
}

async function listProjects(person) {
  const answer = await projects(person, 'list_projects', {});
  const { kept, more } = within(
    answer.projects.map(({ id, name, description, parentId }) => ({
      id,
      name,
      description: cut(description, MAX_DESCRIPTION),
      parentId,
    })),
  );
  return { projects: kept, ...(more ? { more } : {}) };
}

async function listPages(person, { project }) {
  const answer = await projects(person, 'list_project_pages', { project });
  const { kept, more } = within(
    answer.pages.map(({ path, size, updatedAt }) => ({ path, size, updatedAt })),
  );
  return { project: answer.project, pages: kept, ...(more ? { more } : {}) };
}

async function readPage(person, { project, path, offset }) {
  const page = await projects(person, 'read_project_page', {
    project,
    path,
    ...(offset ? { offset } : {}),
  });
  /* Who wrote it last is left out: in a shared project it is another person's address. */
  const { version, updatedAt, text, next, document, size } = page;
  return { path: page.path, version, updatedAt, text, next, document, size };
}

async function searchPages(person, { query, project }) {
  const answer = await projects(person, 'search_project_pages', {
    query,
    ...(project ? { project } : {}),
  });
  const { kept, more } = within(
    answer.matches.map((match) => ({
      project: match.project,
      path: match.path,
      line: match.line,
      text: match.text,
    })),
  );
  return { matches: kept, more: more || answer.more };
}

// ----- the list ----------------------------------------------------------------------------------------------------------------------

const text = (description, maxLength) => ({ type: 'string', description, minLength: 1, maxLength });
const schema = (properties = {}, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const PROJECT = text('A project id from list_projects', 80);
const SKILL = { ...text('A skill name from list_skills', 80), pattern: '^[a-z][a-z0-9-]*$' };

const has = {
  memory: (person) => memoryGate() !== null && tenantAccess.bankOf(person) !== null,
  skills: () => skillsService() !== null,
  projects: () => projectsService() !== null,
};

/** Every tool, with the function that has to be open for it. */
const TOOLS = [
  {
    function: 'memory',
    name: 'recall',
    description:
      'Search what Vera remembers for this person: their own memory, and the one shared with their team where there is one.',
    inputSchema: schema({ query: text('What to look for, in words', 1000) }, ['query']),
    run: recall,
  },
  {
    function: 'skills',
    name: 'list_skills',
    description:
      "List the skills of the person's library: name, description and where it came from.",
    inputSchema: schema({ query: text('A word to look for in name or description', 100) }),
    run: listSkills,
  },
  {
    function: 'skills',
    name: 'get_skill',
    description: 'Read one skill in full: description, instructions and reference files.',
    inputSchema: schema({ name: SKILL }, ['name']),
    run: getSkill,
  },
  {
    function: 'skills',
    name: 'get_rules',
    description: "Read the person's always-on rules: their profile, how to work and how to write.",
    inputSchema: schema(),
    run: getRules,
  },
  {
    function: 'projects',
    name: 'list_projects',
    description:
      'List the projects the person can reach: id, name, what each is for and the one it sits under.',
    inputSchema: schema(),
    run: listProjects,
  },
  {
    function: 'projects',
    name: 'list_project_pages',
    description: "List a project's pages and documents: path, size and when each last changed.",
    inputSchema: schema({ project: PROJECT }, ['project']),
    run: listPages,
  },
  {
    function: 'projects',
    name: 'read_project_page',
    description:
      'Read one page of a project. A long page comes in parts: go on from the offset given as next.',
    inputSchema: schema(
      {
        project: PROJECT,
        path: text("The page's path inside the project, such as status.md", 300),
        offset: { type: 'integer', minimum: 0, description: 'Where to go on from' },
      },
      ['project', 'path'],
    ),
    run: readPage,
  },
  {
    function: 'projects',
    name: 'search_project_pages',
    description:
      'Find lines holding all of the words, in one project or in every project the person can reach.',
    inputSchema: schema({ query: text('The words to find', 200), project: PROJECT }, ['query']),
    run: searchPages,
  },
];

const BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

/** The tools of the functions in `open` that this installation has, for this person. */
const toolsFor = (person, open) =>
  TOOLS.filter((tool) => open.has(tool.function) && has[tool.function](person));

/** What is wrong with `args` for a tool's schema, or null. The schemas are flat: strings and whole numbers, nothing else accepted. */
function argumentProblem({ properties, required }, args) {
  const unknown = Object.keys(args).find((key) => !Object.hasOwn(properties, key));
  if (unknown !== undefined) {
    return 'This tool does not take that argument.';
  }
  const missing = required.find((key) => args[key] === undefined);
  if (missing !== undefined) {
    return `The argument "${missing}" is needed.`;
  }
  for (const [key, value] of Object.entries(args)) {
    const rule = properties[key];
    const fits =
      rule.type === 'integer'
        ? Number.isInteger(value) && value >= rule.minimum
        : typeof value === 'string' &&
          value.length >= rule.minLength &&
          value.length <= rule.maxLength &&
          (!rule.pattern || new RegExp(rule.pattern).test(value));
    if (!fits) {
      return `The argument "${key}" is not valid.`;
    }
  }
  return null;
}

module.exports = { BY_NAME, Problem, toolsFor, argumentProblem };
