/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, "Asking a voice".
 *
 * The tool policy of a turn an app's question started (`asks.js` marks the request with what it may run free): the installation's
 * refusals and asks, and nothing else without a yes. Its own module so the config middleware can apply it to whatever it loads.
 */
function askedConfig(req, config) {
  if (!req._outsideReads) {
    return config;
  }
  const agents = config?.endpoints?.agents;
  /* `askCalls` names tools that run free except for some calls: here they ask unless they are reads. */
  const { askCalls: _askCalls, ...kept } = agents?.toolApproval ?? {};
  return {
    ...config,
    endpoints: {
      ...config?.endpoints,
      agents: {
        ...agents,
        toolApproval: { ...kept, enabled: true, mode: 'default', allow: req._outsideReads },
      },
    },
  };
}

module.exports = { askedConfig };
