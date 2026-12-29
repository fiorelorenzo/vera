/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/servers/projects.md, "Importing a folder".
 *
 * A paired machine sends a folder into one of its person's projects (`vera project import`). `POST /` finds the project of that
 * name among the person's own, or makes it, and sets its instructions when it has none; `PUT /:id/file` writes one page or document
 * into it, under the machine's name. A shared project is refused: what a machine holds does not reach other people without the
 * person reading it first. Mounted by `machinesRemote.js`, behind the machine's key and its `connectors` flag.
 */
const express = require('express');
const mongoose = require('mongoose');
const { logger, isSharedChatProject } = require('@librechat/data-schemas');
const { identityHeaders } = require('~/server/services/tenantIdentity');
const machines = require('~/server/services/machines');

const PROJECT_ID = /^[0-9a-f]{24}$/;
const MAX_NAME = 100;
const MAX_INSTRUCTIONS = 16000;
/** The largest document the service takes. */
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const TIMEOUT_MS = 120_000;

/** @param {(req: object, res: object, options: object) => Promise<{ machine: object, user: object } | null>} authenticate */
function createMachineProjects(authenticate) {
  const router = express.Router();

  /** The person and the service, or an answer already sent. */
  async function open(req, res) {
    const found = await authenticate(req, res);
    if (!found) {
      return null;
    }
    /** As the connector relay gates: what the machine receives, and the section of the person, checked on every call. */
    if (found.machine.receives?.connectors !== true) {
      res.status(403).json({ code: 'NOT_RECEIVED', needs: 'connectors' });
      return null;
    }
    const hidden = machines.hiddenSection(found.user, 'connectors');
    if (hidden) {
      res.status(403).json({ code: 'SECTION_NOT_GRANTED', section: hidden });
      return null;
    }
    /** Loaded at the first call, as the relay loads its other services: it pulls in the head's agent layer. */
    const { projectsService } = require('~/server/services/projectPages');
    const service = projectsService();
    if (!service) {
      res.status(404).json({ code: 'PROJECTS_NOT_CONFIGURED' });
      return null;
    }
    const identity = identityHeaders(found.user, { aud: 'projects', machine: found.machine.id });
    if (Object.keys(identity).length === 0) {
      res.status(503).json({ code: 'PROJECTS_UNAVAILABLE' });
      return null;
    }
    const call = (path, init = {}) =>
      fetch(`${service.url}/v1/projects${path}`, {
        ...init,
        headers: { authorization: `Bearer ${service.token}`, ...identity },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    return { userId: String(found.user.id ?? found.user._id), call };
  }

  /** The key is checked before a byte of the body is read. */
  const known = async (req, res, next) => {
    try {
      req.opened = await open(req, res);
      return req.opened ? next() : undefined;
    } catch (error) {
      logger.error(`[machines] a project import failed: ${error.message}`);
      return res.status(502).json({ code: 'PROJECTS_UNAVAILABLE' });
    }
  };

  const handled = (handler) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      logger.error(`[machines] a project import failed: ${error.message}`);
      res.status(502).json({ code: 'PROJECTS_UNAVAILABLE' });
    }
  };

  /** The person's own project of exactly that name, or a new one with these instructions: an existing one's are never touched. */
  async function projectNamed(userId, name, instructions) {
    const db = require('~/models');
    const { projects } = await db.listChatProjects(userId, { search: name, limit: 100 });
    /* A team's project is nobody's own, a manager's included. */
    const own = projects.find(
      (project) => !project.access && !project.teamId && project.name === name,
    );
    if (own) {
      return { id: String(own._id), set: false };
    }
    const made = await db.createChatProject(userId, { name, instructions });
    return { id: String(made._id), set: Boolean(instructions?.trim()) };
  }

  router.post(
    '/',
    known,
    express.json({ limit: '128kb' }),
    handled(async (req, res) => {
      const { opened } = req;
      const { name, instructions } = req.body ?? {};
      if (typeof name !== 'string' || !name.trim() || name.length > MAX_NAME) {
        return res.status(400).json({ code: 'BAD_NAME', reason: 'a project needs a name' });
      }
      if (
        instructions != null &&
        (typeof instructions !== 'string' || instructions.length > MAX_INSTRUCTIONS)
      ) {
        return res
          .status(400)
          .json({ code: 'BAD_INSTRUCTIONS', reason: 'the instructions are too long' });
      }
      const { id, set } = await projectNamed(opened.userId, name.trim(), instructions ?? undefined);
      if (await isSharedChatProject(mongoose, id)) {
        return res.status(409).json({
          code: 'PROJECT_SHARED',
          reason: 'that project is shared: a folder is imported only into a project of your own',
        });
      }
      const pages = await opened.call(`/${id}/pages`);
      if (!pages.ok) {
        return res.status(502).json({ code: 'PROJECTS_UNAVAILABLE' });
      }
      return res.json({
        id,
        instructions: set ? 'set' : 'kept',
        pages: (await pages.json()).pages.map(({ path, version, op }) => ({ path, version, op })),
      });
    }),
  );

  router.put(
    '/:id/file',
    known,
    express.raw({ type: () => true, limit: MAX_FILE_BYTES }),
    handled(async (req, res) => {
      const { opened } = req;
      const { id } = req.params;
      const db = require('~/models');
      const { path, base } = req.query;
      const project = PROJECT_ID.test(id) ? await db.getChatProject(opened.userId, id) : null;
      if (!project || project.access || typeof path !== 'string') {
        return res.status(404).json({ code: 'NOT_FOUND' });
      }
      if (await isSharedChatProject(mongoose, id)) {
        return res.status(409).json({ code: 'PROJECT_SHARED' });
      }
      const query = new URLSearchParams({ path, ...(typeof base === 'string' ? { base } : {}) });
      const answer = await opened.call(`/${id}/file?${query}`, {
        method: 'PUT',
        body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
      });
      return res.status(answer.status).json(await answer.json());
    }),
  );

  router.use((error, _req, res, next) => {
    if (error?.type === 'entity.too.large') {
      return res.status(413).json({ code: 'BODY_TOO_LARGE' });
    }
    return next(error);
  });

  return router;
}

module.exports = { createMachineProjects };
