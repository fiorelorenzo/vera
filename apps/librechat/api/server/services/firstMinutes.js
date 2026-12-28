/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The first minutes").
 *
 * What the head knows of the first minutes besides the screen a person is at (`personalization.firstMinutes`): whether a model
 * can answer them at all, asked the way their first turn would be.
 */
const { getProviderConfig } = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const { rootSpec } = require('./tenantVera');
const db = require('~/models');

/** The four screens, in order. The client's list is the same (`client/src/data-provider/FirstMinutes/index.ts`). */
const STEPS = Object.freeze(['look', 'answer', 'tools', 'notify']);

/** What kind of provider `agent`'s model is on (`TENANT_MODEL_PROVIDERS`), when the tenant declares it. */
function providerKindOf(agent) {
  try {
    const providers = JSON.parse(process.env.TENANT_MODEL_PROVIDERS ?? '{}');
    return providers?.[agent.provider]?.[agent.model]?.providerKind;
  } catch {
    return undefined;
  }
}

/**
 * Whether the first agent can answer the person of `req`: on a plan, an account of theirs that works; on a key, the endpoint
 * builds with it. A thing that cannot be told (no first agent, a service away) is no reason to hold anyone: true.
 * @param {import('express').Request} req with `user` and `config`
 */
async function canAnswer(req) {
  const agentId = rootSpec(req.config?.modelSpecs)?.preset?.agent_id;
  if (!agentId) {
    return true;
  }
  const stored = await db.getAgent({ id: agentId }, { id: 1, provider: 1, model: 1 });
  if (!stored) {
    return true;
  }
  /* A copy: resolving the turn's model notes on the user object why a plan refused. */
  const user = { ...req.user };
  const { voiceModelFor } = require('./tenantModel');
  const turn = await voiceModelFor({ user, agent: stored, appConfig: req.config });
  const agent = turn?.agent ?? stored;
  if (providerKindOf(agent) === 'subscription') {
    return user.subscriptionRefusal == null;
  }
  try {
    const endpoint = getProviderConfig({ provider: agent.provider, appConfig: req.config });
    await endpoint.getOptions({
      req: { user, config: req.config, body: {}, headers: {}, query: {}, params: {} },
      endpoint: agent.provider,
      model_parameters: { model: agent.model },
      db: { getUserKey: db.getUserKey, getUserKeyValues: db.getUserKeyValues },
    });
    return true;
  } catch (error) {
    logger.info(`[tenant/first-minutes] no model can answer: ${error?.message ?? error}`);
    return false;
  }
}

module.exports = { STEPS, canAnswer };
