/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/outside-doors.md, "Asking a voice".
 *
 * The tool policy of a turn an app's question started (`asks.js` marks the request with what it may run free): the installation's
 * refusals and asks, and nothing else without a yes. Its own module so the config middleware can apply it to whatever it loads.
 */
/** The held chats, for a reader that has no request: the write receipts read the config on their own. */
const held = new Map();

/** Marks `conversationId`'s turn as held with what it may run free, or with null as no longer held. */
function hold(conversationId, reads) {
  if (reads) {
    held.set(conversationId, reads);
  } else {
    held.delete(conversationId);
  }
}
function askedConfig(req, config) {
  if (!req._outsideReads) {
    return config;
  }
  const agents = config?.endpoints?.agents;
  /* `askCalls` names tools that run free except for some calls, and `chat.writeCalls` the changes a chat makes without a card:
   * here both ask. What a chat knows as reading stays free. */
  const { askCalls: _askCalls, chat, ...kept } = agents?.toolApproval ?? {};
  const { writeCalls: _writeCalls, ...reading } = chat ?? {};
  return {
    ...config,
    endpoints: {
      ...config?.endpoints,
      agents: {
        ...agents,
        toolApproval: {
          ...kept,
          ...(chat && { chat: reading }),
          enabled: true,
          mode: 'default',
          /* No yes of an asked turn is remembered, and none remembered before counts. */
          allowAlways: false,
          agentModes: false,
          allow: req._outsideReads,
        },
      },
    },
  };
}

/** `config` as the turn of `conversationId` under way reads it. */
const heldConfig = (conversationId, config) =>
  askedConfig({ _outsideReads: held.get(conversationId) }, config);

module.exports = { askedConfig, heldConfig, hold };
