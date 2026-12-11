/**
 * TENANT-ONLY (LOR-920). Never goes upstream: see docs/fork.md.
 *
 * The head's own skills page, for a person's OWN skills, over the skills service's library (`library.js`) instead of the database.
 * These are middleware placed in front of the page's database handlers (`routes/skills.js`): when the library is not enabled
 * (`library.enabled()`, no tenant layer or no service) every one of them calls `next()` and the page is what it was. When it is:
 *
 *  - a skill the page creates or imports is written to the library, for every voice of the tenant and not for the coding agents;
 *  - a skill in the person's library (the registry carries it, `deployment.ts`, `sourceMetadata.person` the person's key) is read,
 *    edited and deleted through the library, by its id as everywhere on the page;
 *  - the answer of a write carries the skill, and the registry is reloaded once before it goes out (`checkDeploymentSkillsNow`), so
 *    the page's next list has it instead of waiting for the watch's next tick; with no watch running the answer still carries it;
 *  - once the person's database skills are copied (`databaseCopy.complete`), a database id answers not found.
 *
 * The person is always `req.user`. A name or an id in the request only says WHICH of their skills.
 */
const path = require('path');
const JSZip = require('jszip');
const { logger } = require('@librechat/data-schemas');
const {
  checkDeploymentSkillsNow,
  getDeploymentSkillById,
  getDeploymentSkillRegistry,
  parseSkillMarkdown,
  personKeyOfUser,
  personSkillId,
  serializeSkill,
} = require('@librechat/api');
const { deploymentNameTaken, nameRefusal } = require('~/server/services/Skills/personal');
const { LibraryError } = require('~/server/services/Skills/library');

const FRONTMATTER = /^\uFEFF?\s*---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
/** What an archive may hold: the SKILL.md and markdown files directly under references/. Junk a packer adds is ignored. */
const ARCHIVE_JUNK = /(^|\/)(__MACOSX\/|\.DS_Store$)/;
const MAX_ARCHIVE_ENTRIES = 200;
const MAX_ENTRY_BYTES = 256 * 1024;
const MAX_ARCHIVE_BYTES = 1024 * 1024;

const WHY = {
  create: 'Created on the skills page',
  import: 'Imported on the skills page',
  edit: 'Edited on the skills page',
};

/** The text of a SKILL.md without its frontmatter. */
const bodyOfMarkdown = (content) => content.replace(FRONTMATTER, '').trim();

/** The name a file would have: its frontmatter's, else its own filename's without `extension` (the page's rule for a database import). */
const inferName = (parsedName, filename, extension) =>
  parsedName ||
  filename
    .replace(extension, '')
    .replace(/[^a-z0-9-]/gi, '-')
    .replace(/^-+/, '')
    .toLowerCase();

/** The page's error answer for what the service (or the road to it) said. */
function sendLibraryError(res, error) {
  if (!(error instanceof LibraryError)) {
    logger.error('[skills] library call failed unexpectedly:', error);
    return res.status(500).json({ error: 'Error saving the skill' });
  }
  if (error.status === 404) {
    return res.status(404).json({ error: 'Skill not found' });
  }
  if (error.status === 409) {
    return res.status(409).json({ error: 'A skill with this name already exists' });
  }
  if (error.status === 403) {
    return res.status(403).json({ code: 'CAPABILITY_NOT_GRANTED', capability: 'skills.create' });
  }
  if (error.status === 400) {
    const messages =
      error.problems.length > 0 ? error.problems.map((p) => p.message) : [error.message];
    return res.status(400).json({
      error: 'Validation failed',
      issues: messages.map((message) => ({ field: 'skill', code: 'LIBRARY_REFUSED', message })),
      message: messages.join('; '),
    });
  }
  logger.error(`[skills] the skills service failed (${error.code}): ${error.message}`);
  return res.status(502).json({ error: 'The skills service is not answering' });
}

/**
 * @param {ReturnType<import('./library').createLibraryClient>} library
 */
function createLibraryPageHandlers(library) {
  /** The skill in the registry that is `name` of `user`'s library, or undefined. */
  function registrySkill(user, name) {
    const key = personKeyOfUser(user);
    return getDeploymentSkillRegistry()
      .list()
      .find(
        (skill) => skill.name === name && key !== undefined && skill.sourceMetadata.person === key,
      );
  }

  /** The skill the page shows for a library skill: the registry's, with the library's own description and body, and the person as author. */
  function wireOf(user, name, written, listed = registrySkill(user, name)) {
    const key = personKeyOfUser(user);
    const base = listed ?? {
      _id: personSkillId(key, name),
      name,
      frontmatter: {},
      category: '',
      version: 1,
      source: 'deployment',
      sourceMetadata: {
        deployment: true,
        root: 'people',
        person: key,
        voices: library.voices(),
        agents: false,
      },
      fileCount: 0,
      alwaysApply: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    return ownedBy(
      user,
      serializeSkill(
        { ...base, description: written.description, body: written.body, author: '' },
        false,
      ),
    );
  }

  /** A library skill is the person's own: the page decides who may edit by the author, so it is the person (never read from a body). */
  function ownedBy(user, wire) {
    return {
      ...wire,
      author: String(user.id ?? user._id),
      authorName: user.name ?? user.username ?? wire.authorName,
    };
  }

  /** Reloads the registry once, so the next list has what was just written. Never fails the write that already succeeded. */
  async function refresh() {
    try {
      await checkDeploymentSkillsNow();
    } catch (error) {
      logger.warn('[skills] could not reload the library skills after a write:', error);
    }
  }

  /**
   * Runs `onOwn(skill)` for a request about one of the person's library skills by id; a database id of a person whose skills are all
   * copied is not found; anything else goes on to the page's own handlers (which answer another person's skill and a deployment
   * skill as they always did).
   */
  function byId(onOwn) {
    return async (req, res, next) => {
      try {
        if (!library.enabled()) {
          return next();
        }
        const skill = getDeploymentSkillById(req.params.id);
        if (skill) {
          return skill.sourceMetadata?.person !== undefined &&
            skill.sourceMetadata.person === personKeyOfUser(req.user)
            ? await onOwn(req, res, skill)
            : next();
        }
        if (await library.copyComplete(req.user)) {
          return res.status(404).json({ error: 'Skill not found' });
        }
        return next();
      } catch (error) {
        return sendLibraryError(res, error);
      }
    };
  }

  const get = byId(async (req, res, skill) => {
    const current = await library.get(req.user, skill.name);
    if (current == null) {
      return res.status(404).json({ error: 'Skill not found' });
    }
    return res.status(200).json(wireOf(req.user, skill.name, current, skill));
  });

  const patch = byId(async (req, res, skill) => {
    const { expectedVersion, ...rest } = req.body ?? {};
    if (
      typeof expectedVersion !== 'number' ||
      !Number.isInteger(expectedVersion) ||
      expectedVersion < 1
    ) {
      return res
        .status(400)
        .json({ error: 'expectedVersion is required and must be a positive integer' });
    }
    if (rest.name !== undefined && rest.name !== skill.name) {
      return res.status(400).json({
        error: 'Validation failed',
        issues: [
          {
            field: 'name',
            code: 'NAME_FIXED',
            message:
              'A skill keeps its name. Create a new skill with the name you want and delete this one.',
          },
        ],
      });
    }
    if (rest.description === undefined && rest.body === undefined) {
      return res.status(400).json({ error: 'At least one field must be provided for update' });
    }
    const current = await library.get(req.user, skill.name);
    if (current == null) {
      return res.status(404).json({ error: 'Skill not found' });
    }
    if (expectedVersion !== skill.version) {
      return res.status(409).json({
        error: 'skill_version_conflict',
        current: wireOf(req.user, skill.name, current, skill),
      });
    }
    const next = {
      description:
        typeof rest.description === 'string' ? rest.description.trim() : current.description,
      body: typeof rest.body === 'string' ? rest.body.trim() : current.body,
    };
    await library.write(req.user, skill.name, { ...next, why: WHY.edit });
    await refresh();
    return res.status(200).json(wireOf(req.user, skill.name, next));
  });

  const remove = byId(async (req, res, skill) => {
    await library.remove(req.user, skill.name);
    await refresh();
    return res.status(200).json({ id: String(skill._id), deleted: true, cleanupComplete: true });
  });

  /**
   * Writes a new skill of the person's library for every voice of the tenant and not for the coding agents; refuses a name the
   * person already has or a built-in or team skill does. `{ status, body }` is the page's answer.
   */
  async function createSkill(user, { name, description, body, references, why }) {
    if (deploymentNameTaken(name)) {
      return {
        status: 400,
        body: { error: 'Validation failed', issues: nameRefusal(name).issues },
      };
    }
    if ((await library.get(user, name)) != null) {
      return { status: 409, body: { error: 'A skill with this name already exists' } };
    }
    await library.write(user, name, {
      description,
      body,
      ...(references === undefined ? {} : { references }),
      audience: { voices: library.voices(), agents: false },
      origin: 'authored',
      why,
    });
    await refresh();
    return { status: 201, body: wireOf(user, name, { description, body }) };
  }

  async function create(req, res, next) {
    if (!library.enabled()) {
      return next();
    }
    try {
      const body = req.body ?? {};
      if (!body.name || typeof body.name !== 'string') {
        return res.status(400).json({ error: 'Skill name is required' });
      }
      if (!body.description || typeof body.description !== 'string') {
        return res.status(400).json({ error: 'Skill description is required' });
      }
      const answer = await createSkill(req.user, {
        name: body.name,
        description: body.description.trim(),
        body: typeof body.body === 'string' ? body.body.trim() : '',
        why: WHY.create,
      });
      return res.status(answer.status).json(answer.body);
    } catch (error) {
      return sendLibraryError(res, error);
    }
  }

  /** A `.md` file is the skill; a zip (or `.skill`) is its SKILL.md and the markdown files of its references/. */
  async function importSkill(req, res, next) {
    if (!library.enabled()) {
      return next();
    }
    try {
      const { file } = req;
      if (!file) {
        return res.status(400).json({ error: 'No file provided' });
      }
      const extension = path.extname(file.originalname).toLowerCase();
      let parsed;
      if (extension === '.md') {
        parsed = readMarkdown(file.buffer.toString('utf8'), file.originalname, /\.md$/i);
      } else if (extension === '.zip' || extension === '.skill') {
        parsed = await readArchive(file);
      } else {
        parsed = { refusal: 'Only .md, .zip, and .skill files are allowed' };
      }
      if (parsed.refusal) {
        return res.status(400).json({ error: parsed.refusal });
      }
      const { references, ...skill } = parsed;
      const answer = await createSkill(req.user, { ...skill, references, why: WHY.import });
      if (answer.status !== 201 || references === undefined) {
        return res.status(answer.status).json(answer.body);
      }
      const files = references.length + 1;
      return res.status(201).json({
        ...answer.body,
        _importSummary: {
          filesProcessed: files,
          filesSucceeded: files,
          filesFailed: 0,
          errors: [],
        },
      });
    } catch (error) {
      return sendLibraryError(res, error);
    }
  }

  /** The page's list answers a library skill as the person's own (`ownedBy`), as `get` does, so the page lets them edit it. */
  function list(req, res, next) {
    if (!library.enabled()) {
      return next();
    }
    const key = personKeyOfUser(req.user);
    const send = res.json.bind(res);
    res.json = (body) =>
      send(
        Array.isArray(body?.skills)
          ? {
              ...body,
              skills: body.skills.map((skill) =>
                key !== undefined && skill.sourceMetadata?.person === key
                  ? ownedBy(req.user, skill)
                  : skill,
              ),
            }
          : body,
      );
    return next();
  }

  return { list, create, importSkill, get, patch, remove };
}

/** A skill from the text of one `.md` file. */
function readMarkdown(content, filename, extension) {
  const { name, description, parseError } = parseSkillMarkdown(content);
  if (parseError) {
    return { refusal: `The frontmatter of ${filename} is not valid YAML: ${parseError}` };
  }
  const inferred = inferName(name, filename, extension);
  if (!inferred) {
    return { refusal: 'Could not determine the skill name from the file or its frontmatter' };
  }
  return { name: inferred, description: (description ?? '').trim(), body: bodyOfMarkdown(content) };
}

/** A skill and its references from an archive: its SKILL.md at the top or one folder down, and `references/*.md` beside it. */
async function readArchive(file) {
  let zip;
  try {
    zip = await JSZip.loadAsync(file.buffer);
  } catch {
    return { refusal: 'That archive is invalid or corrupt' };
  }
  const entries = Object.keys(zip.files).filter(
    (entry) => !zip.files[entry].dir && !ARCHIVE_JUNK.test(entry),
  );
  if (Object.keys(zip.files).length > MAX_ARCHIVE_ENTRIES) {
    return { refusal: `That archive holds more than ${MAX_ARCHIVE_ENTRIES} files` };
  }
  const skillMd = entries.find((entry) => {
    const segments = entry.replace(/\\/g, '/').split('/').filter(Boolean);
    return segments.length <= 2 && segments[segments.length - 1]?.toUpperCase() === 'SKILL.MD';
  });
  if (!skillMd) {
    return { refusal: 'The archive must contain a SKILL.md file' };
  }
  const segments = skillMd.replace(/\\/g, '/').split('/').filter(Boolean);
  const prefix = segments.length === 2 ? `${segments[0]}/` : '';
  const references = [];
  let total = 0;
  const textOf = async (entry) => {
    const declared = zip.file(entry)?._data?.uncompressedSize ?? 0;
    total += declared;
    if (declared > MAX_ENTRY_BYTES || total > MAX_ARCHIVE_BYTES) {
      return null;
    }
    return zip.file(entry).async('string');
  };
  for (const entry of entries) {
    if (entry === skillMd) {
      continue;
    }
    const relative = entry.replace(/\\/g, '/').slice(prefix.length);
    if (
      !entry.replace(/\\/g, '/').startsWith(prefix) ||
      !/^references\/[^/]+\.md$/i.test(relative)
    ) {
      return {
        refusal: `A skill here is its SKILL.md and the markdown files of its references/ folder, and this archive also holds "${entry}".`,
      };
    }
    const content = await textOf(entry);
    if (content == null) {
      return { refusal: `"${entry}" is too large for a skill.` };
    }
    references.push({ name: relative.slice('references/'.length), content });
  }
  const main = await textOf(skillMd);
  if (main == null) {
    return { refusal: 'The SKILL.md of the archive is too large for a skill.' };
  }
  const skill = readMarkdown(main, file.originalname, /\.(zip|skill)$/i);
  return skill.refusal ? skill : { ...skill, references };
}

module.exports = { createLibraryPageHandlers, sendLibraryError };
