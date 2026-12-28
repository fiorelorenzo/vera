/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/skills.md ("The Skills page: everything that reaches the person").
 *
 * What the head's Skills page reads and writes in the signed-in person's library besides the skills themselves (`routes/skills.js`
 * writes those): the library with who gets each skill, the history of its changes and an undo, how often each skill was used, the always-on rules, each machine's
 * notes, the proposals the person's agents made, and the audience of one skill. Each route is a call of the skills service's
 * `/v1/library/` API (`services/Skills/library.js`, `docs/develop/skills.md`).
 *
 * The person is the verified session's and nothing else: the call is signed for `req.user` (audience `skills`), never for a name in
 * the path, the query or the body, and no header of the caller reaches the service (the machine headers are the machine relay's
 * alone, `routes/machinesRemote.js`). Every part of a request is checked against its own shape and re-built before it is forwarded, so
 * a body cannot carry a field of its own to the service. Reading needs the identity, writing needs `skills.create`, which the
 * service decides from the person's role. Answers 404 when the library is not enabled (`library.enabled()`).
 *
 * Somebody who is only in a team holds no section: they reach their own rules files (`/rules`, `middleware/personRoutes.js`), and the
 * service takes their identity at that door alone.
 */
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { checkDeploymentSkillsNow } = require('@librechat/api');
const { requireJwtAuth } = require('~/server/middleware');
const { requireSection } = require('~/server/services/tenantAccess');
const { isPerson } = require('~/server/services/guestRole');
const library = require('~/server/services/Skills/library');

const router = express.Router();

const { LibraryError } = library;
const MAX_BODY_BYTES = 1024 * 1024;
/** A skill name: lowercase words joined by hyphens, at most 48 characters (`isValidSkillName` in `src/services/skills/lint.mjs`). */
const NAME = /^(?=.{1,48}$)[a-z][a-z0-9]*(?:-[a-z0-9]+){0,5}$/;
/** A machine id (`isMachineId` in `src/tenant/library-layout.mjs`). */
const MACHINE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const RULE_FILES = ['profile.md', 'rules.md', 'writing.md'];
/** A text of the always-on set, as a proposal names its target: a rules file or one machine's notes. */
const TEXT_FILE =
  /^(?:rules\/(?:profile|rules|writing)\.md|machines\/[a-z0-9][a-z0-9-]{0,39}\/notes\.md)$/;
const PROPOSAL = /^[0-9a-f]{12}$/;
const COMMIT = /^[0-9a-f]{7,40}$/;
const STATES = ['open', 'approved', 'refused'];
const DECISIONS = ['approve', 'refuse'];
/** The longest reason the service keeps; a longer one is cut by the service, not refused. */
const WHY_MAX = 600;

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
const skillsSection = requireSection('skills');
router.use(requireJwtAuth, (req, res, next) =>
  isPerson(req.user) ? next() : skillsSection(req, res, next),
);
router.use((_req, res, next) =>
  library.enabled()
    ? next()
    : res.status(404).json({ ok: false, code: 'not_found', message: 'not found' }),
);
router.use(express.json({ limit: MAX_BODY_BYTES }));

/**
 * A change of a skill's audience, or an undo, changes what the head resolves: the skills are read again now, so the next list has it, not
 * at the watch's next tick. It never fails the change that already happened.
 */
async function reloaded(answer) {
  try {
    await checkDeploymentSkillsNow();
  } catch (error) {
    logger.warn('[tenant/library] could not reload the skills after a change:', error);
  }
  return answer;
}

const bad = (message) => ({ status: 400, code: 'bad_request', message });

/** An optional reason: a string, or nothing. */
function whyOf(body) {
  return typeof body?.why === 'string' && body.why.trim() !== ''
    ? { why: body.why.slice(0, WHY_MAX) }
    : {};
}

/**
 * One route: `check(req)` refuses a request that is not shaped as the route takes it (`{ status, code, message }`, or null to go on),
 * then `work(req)` calls the library as the session's person and its answer goes out as the service gave it, a refusal with its
 * status, code, message and problems.
 */
const route = (check, work) => async (req, res) => {
  try {
    const refused = check?.(req) ?? null;
    if (refused) {
      return res
        .status(refused.status)
        .json({ ok: false, code: refused.code, message: refused.message });
    }
    return res.json(await work(req));
  } catch (error) {
    if (error instanceof LibraryError) {
      return res.status(error.status).json({
        ok: false,
        code: error.code,
        message: error.message,
        problems: error.problems,
      });
    }
    logger.error(`[tenant/library] ${error?.message ?? error}`);
    return res
      .status(500)
      .json({ ok: false, code: 'internal', message: 'the skills service could not do that' });
  }
};

/** The library with who gets each skill, its limits, whether the person may write, and the tenant's voices. */
router.get(
  '/skills',
  route(null, async (req) => ({ ...(await library.list(req.user)), voices: library.voices() })),
);

/** Who gets a skill: the voices, the coding agents, and every machine (`null`) or some. Nothing of its text. */
router.post(
  '/skills/:name/audience',
  route(
    (req) => {
      const { voices, agents, machines } = req.body ?? {};
      if (!NAME.test(req.params.name)) {
        return { status: 404, code: 'not_found', message: 'no such skill' };
      }
      if (voices !== undefined && !(Array.isArray(voices) && voices.every(isShortText))) {
        return bad('`voices` is a list of agent ids');
      }
      if (agents !== undefined && typeof agents !== 'boolean') {
        return bad('agents is true or false');
      }
      if (
        machines !== undefined &&
        machines !== null &&
        !(Array.isArray(machines) && machines.every((m) => MACHINE.test(m)))
      ) {
        return bad('machines is null (every machine) or a list of machine ids');
      }
      return null;
    },
    async (req) => {
      const { voices, agents, machines } = req.body ?? {};
      return reloaded(
        await library.request(req.user, 'POST', `/skills/${req.params.name}/audience`, {
          ...(voices === undefined ? {} : { voices }),
          ...(agents === undefined ? {} : { agents }),
          ...(machines === undefined ? {} : { machines }),
          ...whyOf(req.body),
        }),
      );
    },
  ),
);

/** The commits that touched the library, newest first: all of them, or one skill's (`name`), one machine's (`machine`) or one text's (`file`). */
router.get(
  '/history',
  route(
    (req) => {
      const { name, machine, limit, file } = req.query;
      if (name !== undefined && !(typeof name === 'string' && NAME.test(name))) {
        return { status: 404, code: 'not_found', message: 'no such skill' };
      }
      if (machine !== undefined && !(typeof machine === 'string' && MACHINE.test(machine))) {
        return bad('machine is not a machine id');
      }
      if (limit !== undefined && !(typeof limit === 'string' && /^\d{1,3}$/.test(limit))) {
        return bad('limit is a number');
      }
      if (file !== undefined && !(typeof file === 'string' && TEXT_FILE.test(file))) {
        return bad("file is a rules file or a machine's notes");
      }
      return null;
    },
    (req) => {
      const query = new URLSearchParams();
      for (const key of ['name', 'machine', 'file', 'limit']) {
        if (req.query[key] !== undefined) {
          query.set(key, req.query[key]);
        }
      }
      return library.request(
        req.user,
        'GET',
        `/history${query.size > 0 ? `?${query.toString()}` : ''}`,
      );
    },
  ),
);

/** In how many of the person's conversations each skill was reached for over the last `days` (30 by default, at most 90). */
router.get(
  '/usage',
  route(
    (req) =>
      req.query.days === undefined || /^\d{1,2}$/.test(String(req.query.days))
        ? null
        : bad('days is a number'),
    (req) =>
      library.request(
        req.user,
        'GET',
        `/usage${req.query.days === undefined ? '' : `?days=${req.query.days}`}`,
      ),
  ),
);

/** Undoes one commit of the library with a new commit. */
router.post(
  '/undo',
  route(
    (req) =>
      COMMIT.test(String(req.body?.commit ?? '')) ? null : bad('commit must be a commit id'),
    async (req) =>
      reloaded(
        await library.request(req.user, 'POST', '/undo', {
          commit: req.body.commit,
          ...whyOf(req.body),
        }),
      ),
  ),
);

/** The three rules files with the always-on size and its limit. */
router.get(
  '/rules',
  route(null, (req) => library.request(req.user, 'GET', '/rules')),
);

router.put(
  '/rules/:file',
  route(
    (req) => {
      if (!RULE_FILES.includes(req.params.file)) {
        return { status: 404, code: 'not_found', message: 'no such rules file' };
      }
      return typeof req.body?.text === 'string' ? null : bad('text is required');
    },
    (req) =>
      library.request(req.user, 'PUT', `/rules/${req.params.file}`, {
        text: req.body.text,
        ...whyOf(req.body),
      }),
  ),
);

/** One machine's notes. */
router.get(
  '/machines/:id/notes',
  route(
    (req) =>
      MACHINE.test(req.params.id)
        ? null
        : { status: 404, code: 'not_found', message: 'no such machine' },
    (req) => library.request(req.user, 'GET', `/machines/${req.params.id}/notes`),
  ),
);

router.put(
  '/machines/:id/notes',
  route(
    (req) => {
      if (!MACHINE.test(req.params.id)) {
        return { status: 404, code: 'not_found', message: 'no such machine' };
      }
      return typeof req.body?.text === 'string' ? null : bad('text is required');
    },
    (req) =>
      library.request(req.user, 'PUT', `/machines/${req.params.id}/notes`, {
        text: req.body.text,
        ...whyOf(req.body),
      }),
  ),
);

/** The proposals to change the always-on text, by state (all of them without one). Only an agent makes one, so there is no route for that. */
router.get(
  '/proposals',
  route(
    (req) =>
      req.query.state === undefined || STATES.includes(req.query.state)
        ? null
        : bad('state is open, approved or refused'),
    (req) =>
      library.request(
        req.user,
        'GET',
        `/proposals${req.query.state === undefined ? '' : `?state=${req.query.state}`}`,
      ),
  ),
);

/** The person's decision on one proposal: approve (it is applied, in the same commit) or refuse. */
router.post(
  '/proposals/:id',
  route(
    (req) => {
      if (!PROPOSAL.test(req.params.id)) {
        return { status: 404, code: 'not_found', message: 'no such proposal' };
      }
      return DECISIONS.includes(req.body?.decision) ? null : bad('decision is approve or refuse');
    },
    (req) =>
      library.request(req.user, 'POST', `/proposals/${req.params.id}`, {
        decision: req.body.decision,
        ...whyOf(req.body),
      }),
  ),
);

function isShortText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

router.use((_req, res) =>
  res.status(404).json({ ok: false, code: 'not_found', message: 'not found' }),
);

module.exports = router;
