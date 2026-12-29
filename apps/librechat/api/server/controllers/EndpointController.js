const { getEndpointsConfig } = require('~/server/services/Config');
const { isPerson } = require('~/server/services/guestRole');

async function endpointController(req, res) {
  /* TENANT-ONLY: somebody only in a team runs their own agent and nothing else; no endpoint of the installation is named. */
  if (isPerson(req.user)) {
    return res.json({ agents: { order: 0, disableBuilder: true, capabilities: [] } });
  }
  const endpointsConfig = await getEndpointsConfig(req);
  res.send(JSON.stringify(endpointsConfig));
}

module.exports = endpointController;
