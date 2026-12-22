// A voice with a browser can hand a browser task to a helper with that browser's tools only, a context of its own and its own model
// (`models.routing.browserAgent`). The helper is a delegated voice derived here, so everything that syncs a voice and everything the head does for
// a delegated one applies to it as it stands. Only the sync reads the expanded tenant: the picker, Settings and the tenant file never hold a helper.
import { isBrowserMount } from "../../guard/gated-tools.mjs";
import { textIn } from "../render/tenant-text.mjs";

/** What a helper mounts beside its voice's browser mounts, when the voice does. */
const BESIDE = ["escalation", "workspace"];
/** Workspace tools that are not about files a browser task reads or saves. */
const NOT_FILE_TOOLS = new Set(["workspace_run_mcp_workspace", "workspace_import_mcp_workspace"]);

export const helperIdOf = (voiceId) => `${voiceId}-browser`;

/** `keys`, the tool keys mounted for `voice`, as the voice is given them. */
export const helperTools = (voice, keys) => (voice.helperOf ? keys.filter((key) => !NOT_FILE_TOOLS.has(key)) : keys);

/**
 * `tenant` with a helper after each voice that mounts a browser: the voice gains `browserHelper` (and `helperOnly` when it delegated to no one
 * before), the helper carries `helperOf`. `tenant` itself when the switch is off, no model was found for the job, or no voice has a browser.
 */
export function withBrowserHelpers(tenant) {
  const model = tenant.models?.routing?.browserAgent;
  if (tenant.features?.browserHelper === false || model === undefined) return tenant;
  const taken = new Set(tenant.voices.map((voice) => voice.id));
  const helpers = [];
  const voices = tenant.voices.map((voice) => {
    const mounts = voice.servers.filter(isBrowserMount);
    const id = helperIdOf(voice.id);
    if (mounts.length === 0 || taken.has(id)) return voice;
    const servers = voice.servers.filter((name) => mounts.includes(name) || BESIDE.includes(name));
    const own = (map) => Object.fromEntries(Object.entries(map).filter(([name]) => servers.includes(name)));
    const name = textIn(tenant, voice.label);
    helpers.push({
      ...voice,
      id,
      helperOf: voice.id,
      label: `${name} · browser`,
      description: `Browser work for ${name}. Give it the whole task: it opens, reads and acts on the pages, and answers with what it found or did and the pages it relied on.`,
      model,
      delegatedModel: undefined,
      softDefault: undefined,
      subagents: undefined,
      asks: false,
      servers,
      deny: own(voice.deny),
      keep: own(voice.keep),
      eager: voice.eager.filter((key) => servers.some((server) => key.endsWith(`_mcp_${server}`))),
    });
    return {
      ...voice,
      browserHelper: id,
      ...(voice.subagents ? {} : { helperOnly: true }),
      subagents: { allowSelf: voice.subagents?.allowSelf ?? false, childVoices: [...(voice.subagents?.childVoices ?? []), id] },
    };
  });
  return helpers.length === 0 ? tenant : { ...tenant, voices: [...voices, ...helpers] };
}
