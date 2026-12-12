// `list_browser_profiles` (LOR-776): what the voice is told about the browser profiles of the person it speaks to. The person is the signed identity
// the head put on the call (`caller`), never an argument, so a voice can only ever read its own person's profiles: the answer is built by
// `src/services/browser-broker/profile-listing.mjs` from the profiles that caller may use, and a profile of anyone else is not in it, not even by name.
// It is read at every call, so a sign-in the browser shows a minute ago is in the next answer.
import { isBrowserMount } from "../../../guard/gated-tools.mjs";
import { profilesOf } from "../browser-live/live-server.mjs";
import { profilesFor, renderProfiles } from "../browser-broker/profile-listing.mjs";

export const LIST_BROWSER_PROFILES_TOOL = {
  name: "list_browser_profiles",
  description: "The person's browser profiles with the sites and accounts each is signed in to and what it is for. Call it before opening a site, then use the browser tools of the profile signed in to that site.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

/**
 * @param {object} input
 * @param {object} input.tenant the tenant, read afresh so a connector added in Settings shows without a restart
 * @param {{ email?: string, isOwner?: boolean }} input.caller
 * @param {() => Promise<Array<object>>} input.registry the box's profile registry through the harness; empty when it has none
 * @param {() => object} input.records the records Settings keeps (`readProfileRecords`)
 * @returns {Promise<{ isError: boolean, text: string }>}
 */
export async function listBrowserProfiles({ tenant, caller, registry, records }) {
  try {
    const profiles = profilesFor({
      tenant,
      caller,
      mounts: profilesOf(tenant, isBrowserMount),
      registry: await registry(),
      records: records(),
      machine: tenant.browserPanel?.machineProfiles === true,
    });
    return { isError: false, text: renderProfiles(profiles) };
  } catch (e) {
    return { isError: true, text: String(e.message || e) };
  }
}
