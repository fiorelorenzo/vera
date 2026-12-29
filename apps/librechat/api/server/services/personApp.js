/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Somebody who is only in a team").
 *
 * What the app is told when somebody who is only in a team (`PERSON`) signs in: their Vera as the one voice, the product's own
 * face, the models of the vendors they hold a key of and the pages that are theirs. All of it is the product's or their own:
 * no voice, model, face or name of the installation.
 */
/*
 * The routers that read this load in specs with the libraries stood in for, so what it needs is required when it runs.
 */

/** `OUTSIDER_AGENT_ID` of `ownAgents.js`, spelled here for the same reason. */
const OUTSIDER_AGENT_ID = 'agent_outsider';

const VOICE = 'vera';

/** The one voice of theirs, in the shape the app reads a tenant's voices in. */
const PERSON_SPECS = Object.freeze({
  list: [
    {
      name: VOICE,
      label: 'Vera',
      default: true,
      softDefault: true,
      preset: { endpoint: 'agents', agent_id: OUTSIDER_AGENT_ID },
    },
  ],
});

/** The product's face, before what the person chose: neutral colours and the look the first agent wears when nothing names one. */
const PERSON_FACE = Object.freeze({
  default: 'en',
  palette: {
    fg: '#1f2328',
    bg: '#eaeef2',
    ring: '#1f2328',
    dark: { fg: '#e6edf3', bg: '#2d333b', ring: '#e6edf3' },
  },
  looks: { [VOICE]: { character: 'bob' } },
});

const personFace = (user) =>
  require('~/server/services/tenantVera').withPersonalLook(user, PERSON_FACE, PERSON_SPECS);

const VENDOR_NAMES = { anthropic: 'Anthropic', openAI: 'OpenAI', google: 'Google' };
const VENDOR_KINDS = { anthropic: 'anthropic', openAI: 'openai', google: 'google' };

/** `[endpoint, vendor]` of the vendors `userId` holds a key of, in the product's order. */
async function heldVendors(userId) {
  const { OWN_VENDORS, ownKeyHoldings } = require('@librechat/api');
  const held = (await ownKeyHoldings(userId)) ?? [];
  return Object.entries(OWN_VENDORS).filter(([, vendor]) => held.includes(vendor.providerId));
}

const refOf = (vendor, model) => `${vendor.providerId}/${model}`;

/** The model picker's groups, one per key held, and the model a chat answers with when none was picked (`chooseModel`). */
async function personPicker(user) {
  const { humanizeModelId } = require('librechat-data-provider');
  const vendors = await heldVendors(user.id);
  const [first] = vendors;
  return {
    modelChoices: vendors.map(([endpoint, vendor]) => ({
      id: vendor.providerId,
      providerId: vendor.providerId,
      label: VENDOR_NAMES[endpoint],
      kind: VENDOR_KINDS[endpoint],
      own: true,
      models: vendor.models.map((id) => ({
        id,
        label: humanizeModelId(id),
        ref: refOf(vendor, id),
        endpoint,
      })),
    })),
    voiceModels: first ? { [OUTSIDER_AGENT_ID]: refOf(first[1], first[1].models[1]) } : {},
    chosenVoiceModels: {},
  };
}

/** The model `ref` names among the vendors `userId` holds a key of, or undefined. */
async function personModelOf(userId, ref) {
  if (typeof ref !== 'string') {
    return undefined;
  }
  const slash = ref.indexOf('/');
  const vendor = (await heldVendors(userId)).find(
    ([, held]) => held.providerId === ref.slice(0, slash),
  )?.[1];
  const model = ref.slice(slash + 1);
  return vendor?.models.includes(model) ? model : undefined;
}

/** What `/api/config` says to a person account besides what an outsider is told. */
async function personConfig(user, anonymousInterface) {
  const { isMemoryBrowserConfigured } = require('~/server/services/memoryBrowser');
  const { isWorkspaceFilesConfigured } = require('~/server/services/workspaceFiles');
  const settings = Boolean(process.env.TENANT_SETTINGS_URL && process.env.TENANT_SETTINGS_API_KEY);
  return {
    ...(await personPicker(user)),
    modelSpecs: PERSON_SPECS,
    face: personFace(user),
    firstAgentName: 'Vera',
    /* The product's name: the installation's own title is not theirs to read. */
    appTitle: 'Vera',
    voicePicker: false,
    sharedLinksEnabled: false,
    /* Upstream's line under the composer names upstream. */
    customFooter: '',
    sections: ['files', 'memory'],
    workspaceFilesEnabled: isWorkspaceFilesConfigured(),
    memoryBrowserEnabled: isMemoryBrowserConfigured(),
    settingsEnabled: settings,
    ownKeysEnabled: settings,
    interface: {
      ...anonymousInterface,
      modelSelect: false,
      parameters: false,
      presets: false,
      multiConvo: false,
      bookmarks: false,
      fileSearch: false,
      webSearch: false,
      runCode: false,
      feedback: false,
      /* The context gauge reads the installation's token prices. */
      contextUsage: false,
    },
  };
}

module.exports = {
  VOICE,
  PERSON_SPECS,
  personFace,
  personConfig,
  personPicker,
  personModelOf,
};
