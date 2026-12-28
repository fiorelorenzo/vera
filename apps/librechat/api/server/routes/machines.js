const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { requireJwtAuth } = require('~/server/middleware');
const { requireSection, cannotConnect, permissionFrom } = require('~/server/services/tenantAccess');
const machines = require('~/server/services/machines');
const { withdrawAsks } = require('~/server/services/machineAsks');

/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/machines.md ("Machines: pairing and the relay").
 *
 * The signed-in person's machines, behind the session and the `connections` section, which listing and closing do not need (`GET /`,
 * `DELETE /:id`, `DELETE /tickets`, `DELETE /tickets/:id`). Whose machines these are is the session's, never a parameter: another
 * person's machine, ticket or request is "not found". The routes the machines themselves call (pairing, the relay)
 * are `routes/machinesRemote.js`.
 *
 *   GET    /                          the person's machines
 *   PATCH  /:id                       { name } rename (the id stays)
 *   GET    /hook-settings             what the product's hooks are configured with, for all of the person's machines: { gmail: { typedClosingServers }, updatedAt }
 *   PUT    /hook-settings             { gmail: { typedClosingServers: [name] } } the same, stored (400 INVALID_HOOK_SETTINGS for a name that is not a connector name, or more than 20)
 *   PATCH  /:id/hooks                 { hooks: { <hook id>: boolean } } switch some of the product's hooks on or off for this machine (400 on an unknown id)
 *   PATCH  /:id/services              { services: { <service id>: boolean } } switch some services of this machine's profile on or off (403 for one the person cannot see)
 *   DELETE /:id                       disconnect (revoke the key at once, keep the row), or remove a row already revoked
 *   DELETE /tickets                   burn every open ticket and every approved request nobody collected
 *   DELETE /tickets/:id               burn an unspent ticket
 *   GET    /:id/activity              what the machine wrote to the person's library
 *   POST   /tickets                   { name, receives? } a pairing ticket (single use, 10 minutes, 3 open at most)
 *   GET    /requests                  the pairing requests waiting for the person, with their code
 *   POST   /requests/:id/approve      the machine that shows this code may have a key
 *   POST   /requests/:id/refuse       it may not (the ticket is burned)
 */
const router = express.Router();

const REQUEST_ID = /^[a-f0-9]{24}$/;

router.use(requireJwtAuth);
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

/* What a person may always do with their own, whatever sections their role has: see what can enter and close it. */
router.get('/', async (req, res) => {
  try {
    const [list, rules] = await Promise.all([
      machines.listMachines(req.user),
      machines.rulesState(req.user),
    ]);
    res.json({ machines: list, rules, remotePath: '/api/machines/remote' });
  } catch (error) {
    logger.error(`[machines] could not list the machines: ${error.message}`);
    res.status(500).json({ code: 'MACHINES_UNAVAILABLE' });
  }
});

router.delete('/tickets', async (req, res) => {
  try {
    await machines.cancelPairings(req.user);
    return res.status(204).end();
  } catch (error) {
    logger.error(`[machines] could not cancel the pairings: ${error.message}`);
    return res.status(500).json({ code: 'MACHINES_UNAVAILABLE' });
  }
});

router.delete('/tickets/:id', async (req, res) => {
  if (!REQUEST_ID.test(req.params.id)) {
    return res.status(404).json({ code: 'TICKET_NOT_FOUND' });
  }
  try {
    return (await machines.revokeTicket(req.user, req.params.id))
      ? res.status(204).end()
      : res.status(404).json({ code: 'TICKET_NOT_FOUND' });
  } catch (error) {
    logger.error(`[machines] could not revoke a ticket: ${error.message}`);
    return res.status(500).json({ code: 'MACHINES_UNAVAILABLE' });
  }
});

router.delete('/:id', async (req, res) => {
  if (!machines.isMachineId(req.params.id)) {
    return res.status(404).json({ code: 'MACHINE_NOT_FOUND' });
  }
  try {
    if (!(await machines.removeMachine(req.user, req.params.id))) {
      return res.status(404).json({ code: 'MACHINE_NOT_FOUND' });
    }
    await withdrawAsks(req.user, req.params.id);
    await require('./codeRunner').forgetRunner(req.user, req.params.id);
    return res.status(204).end();
  } catch (error) {
    logger.error(`[machines] could not remove a machine: ${error.message}`);
    return res.status(500).json({ code: 'MACHINES_UNAVAILABLE' });
  }
});

/* Everything from here on needs the section. */
router.use(requireSection('connections'));

router.get('/hook-settings', async (req, res) => {
  try {
    const stored = await machines.getHookSettings(req.user);
    return res.json(stored ?? { gmail: { typedClosingServers: [] }, updatedAt: null });
  } catch (error) {
    logger.error(`[machines] could not read the hook settings: ${error.message}`);
    return res.status(500).json({ code: 'MACHINES_UNAVAILABLE' });
  }
});

router.put('/hook-settings', async (req, res) => {
  const settings = machines.parseHookSettings(req.body);
  if (settings === null) {
    return res.status(400).json({ code: 'INVALID_HOOK_SETTINGS' });
  }
  try {
    return res.json(await machines.setHookSettings(req.user, settings));
  } catch (error) {
    logger.error(`[machines] could not store the hook settings: ${error.message}`);
    return res.status(500).json({ code: 'MACHINES_UNAVAILABLE' });
  }
});

/** Pairing a machine is connecting something of one's own: refused without the permission for it (`accounts.machine`), saying who gives it. */
const machineRefused = (req, res) =>
  cannotConnect(req.user).includes('machine') &&
  Boolean(
    res
      .status(403)
      .json({ code: 'ACCOUNT_NOT_ALLOWED', kind: 'machine', permissionFrom: permissionFrom() }),
  );

router.post('/tickets', async (req, res) => {
  if (machineRefused(req, res)) {
    return undefined;
  }
  const name = machines.cleanName(req.body?.name);
  const asked = machines.parseFlags(req.body?.receives, true);
  if (name === null) {
    return res.status(400).json({ code: 'INVALID_MACHINE_NAME' });
  }
  if (!asked || !Object.values(asked).some(Boolean)) {
    return res.status(400).json({ code: 'INVALID_RECEIVES' });
  }
  /** What a machine may be given is bounded by the sections the person sees: asking for more is refused, and not asking gives what they can. */
  const limited = machines.limitReceives(req.user, asked, req.body?.receives === undefined);
  if (limited.refused) {
    return res.status(403).json({ code: 'SECTION_NOT_GRANTED', section: limited.refused });
  }
  const { receives } = limited;
  try {
    const made = await machines.createTicket(req.user, { name, receives });
    if (made.refused) {
      return res.status(409).json({ code: made.refused, max: machines.MAX_OPEN_TICKETS });
    }
    return res.status(201).json(made);
  } catch (error) {
    logger.error(`[machines] could not make a ticket: ${error.message}`);
    return res.status(500).json({ code: 'MACHINES_UNAVAILABLE' });
  }
});

router.get('/requests', async (req, res) => {
  try {
    res.json({ requests: await machines.listRequests(req.user) });
  } catch (error) {
    logger.error(`[machines] could not list the pairing requests: ${error.message}`);
    res.status(500).json({ code: 'MACHINES_UNAVAILABLE' });
  }
});

for (const decision of ['approve', 'refuse']) {
  router.post(`/requests/:id/${decision}`, async (req, res) => {
    if (!REQUEST_ID.test(req.params.id)) {
      return res.status(404).json({ code: 'REQUEST_NOT_FOUND' });
    }
    if (decision === 'approve' && machineRefused(req, res)) {
      return undefined;
    }
    try {
      const decided = await machines.decideRequest(req.user, req.params.id, decision);
      return decided ? res.json(decided) : res.status(404).json({ code: 'REQUEST_NOT_FOUND' });
    } catch (error) {
      logger.error(`[machines] could not ${decision} a pairing request: ${error.message}`);
      return res.status(500).json({ code: 'MACHINES_UNAVAILABLE' });
    }
  });
}

router.get('/:id/activity', async (req, res) => {
  if (!machines.isMachineId(req.params.id)) {
    return res.status(404).json({ code: 'MACHINE_NOT_FOUND' });
  }
  try {
    if (!(await machines.findMachine(req.user, req.params.id))) {
      return res.status(404).json({ code: 'MACHINE_NOT_FOUND' });
    }
    const entries = await machines.machineActivity(req.user, req.params.id);
    return entries ? res.json({ entries }) : res.status(502).json({ code: 'SKILLS_UNAVAILABLE' });
  } catch (error) {
    logger.error(`[machines] could not read what a machine wrote: ${error.message}`);
    return res.status(500).json({ code: 'MACHINES_UNAVAILABLE' });
  }
});

router.get('/:id/calls', async (req, res) => {
  if (!machines.isMachineId(req.params.id)) {
    return res.status(404).json({ code: 'MACHINE_NOT_FOUND' });
  }
  try {
    return res.json({ calls: await machines.machineCalls(req.user, req.params.id) });
  } catch (error) {
    logger.error(`[machines] could not read a machine's calls: ${error.message}`);
    return res.status(500).json({ code: 'MACHINES_UNAVAILABLE' });
  }
});

router.post('/:id/rotate', async (req, res) => {
  if (!machines.isMachineId(req.params.id)) {
    return res.status(404).json({ code: 'MACHINE_NOT_FOUND' });
  }
  try {
    const rotated = await machines.rotateKey(req.user, req.params.id);
    if (rotated?.refused) {
      const { refused: code, message } = rotated;
      return res.status(409).json({ code, ...(message ? { message } : {}) });
    }
    return rotated ? res.json(rotated) : res.status(404).json({ code: 'MACHINE_NOT_FOUND' });
  } catch (error) {
    logger.error(`[machines] could not rotate a machine's key: ${error.message}`);
    return res.status(500).json({ code: 'MACHINES_UNAVAILABLE' });
  }
});

router.patch('/:id', async (req, res) => {
  const name = machines.cleanName(req.body?.name);
  if (name === null) {
    return res.status(400).json({ code: 'INVALID_MACHINE_NAME' });
  }
  if (!machines.isMachineId(req.params.id)) {
    return res.status(404).json({ code: 'MACHINE_NOT_FOUND' });
  }
  try {
    const renamed = await machines.renameMachine(req.user, req.params.id, name);
    return renamed ? res.json(renamed) : res.status(404).json({ code: 'MACHINE_NOT_FOUND' });
  } catch (error) {
    logger.error(`[machines] could not rename a machine: ${error.message}`);
    return res.status(500).json({ code: 'MACHINES_UNAVAILABLE' });
  }
});

router.patch('/:id/hooks', async (req, res) => {
  const switches = machines.parseHookSwitches(req.body?.hooks);
  if (switches === null) {
    return res.status(400).json({ code: 'INVALID_HOOKS' });
  }
  if (!machines.isMachineId(req.params.id)) {
    return res.status(404).json({ code: 'MACHINE_NOT_FOUND' });
  }
  try {
    const changed = await machines.setMachineHooks(req.user, req.params.id, switches);
    return changed ? res.json(changed) : res.status(404).json({ code: 'MACHINE_NOT_FOUND' });
  } catch (error) {
    logger.error(`[machines] could not switch a machine's hooks: ${error.message}`);
    return res.status(500).json({ code: 'MACHINES_UNAVAILABLE' });
  }
});

router.patch('/:id/services', async (req, res) => {
  const switches = machines.parseServiceSwitches(req.body?.services);
  if (switches === null) {
    return res.status(400).json({ code: 'INVALID_SERVICES' });
  }
  if (!machines.isMachineId(req.params.id)) {
    return res.status(404).json({ code: 'MACHINE_NOT_FOUND' });
  }
  try {
    const changed = await machines.setMachineServices(req.user, req.params.id, switches);
    if (changed?.refused) {
      return res.status(403).json({ code: 'SECTION_NOT_GRANTED', section: changed.refused });
    }
    if (changed && switches.code === false) {
      await require('./codeRunner').forgetRunner(req.user, req.params.id);
    }
    if (changed && switches.ask === false) {
      await withdrawAsks(req.user, req.params.id);
    }
    return changed ? res.json(changed) : res.status(404).json({ code: 'MACHINE_NOT_FOUND' });
  } catch (error) {
    logger.error(`[machines] could not switch a machine's services: ${error.message}`);
    return res.status(500).json({ code: 'MACHINES_UNAVAILABLE' });
  }
});

module.exports = router;
