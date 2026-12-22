/**
 * Which remote picture loads by itself: only one bound to the result of a connector that lists its host (`imageHosts`, an operator's
 * declaration), at exactly the address that result holds. Everything else (a literal a model typed, another host, the sandbox's or a
 * web search's output) is fetched only when the person presses for it: a tool can echo what a model, or a page that steered it, wrote,
 * and fetching such an address by itself would send whatever is in it.
 */
import { callAddresses } from './references';
import type { CallAddresses, SurfaceSources } from './references';

/** Their results are whatever a run or a web page wrote, whatever a configuration says. */
const NEVER: Readonly<Record<string, true>> = { workspace: true, websearch: true };

/** The addresses of a call are read once for the pictures of a surface, which ask together. */
const TTL_MS = 30_000;
const MAX_CACHED = 500;

export function hostListed(url: string, hosts: readonly string[] | undefined): boolean {
  if (hosts == null || hosts.length === 0) {
    return false;
  }
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return hosts.some((entry) =>
    entry.startsWith('*.') ? host.endsWith(entry.slice(1)) : host === entry,
  );
}

export interface PictureQuestion {
  /** Who is asking, and where: the key the call's addresses are remembered under. */
  userId: string;
  conversationId: string;
  callId: string;
  url: string;
  sources: SurfaceSources;
  /** The hosts the server of that name lists, when it is an operator's server. */
  imageHosts: (server: string) => Promise<readonly string[] | undefined>;
}

/**
 * The hosts a picture may be fetched from without a press, when this one may: the list of the connector whose result it is bound to,
 * which every redirect is held to as well. Null when only a press fetches it.
 */
export function createPictureRule(
  now: () => number = Date.now,
): (question: PictureQuestion) => Promise<readonly string[] | null> {
  const cache = new Map<string, { at: number; held: Promise<CallAddresses | null> }>();
  return async ({ userId, conversationId, callId, url, sources, imageHosts }) => {
    const key = JSON.stringify([userId, conversationId, callId]);
    let entry = cache.get(key);
    if (entry == null || now() - entry.at > TTL_MS) {
      entry = { at: now(), held: callAddresses(sources, callId) };
      cache.delete(key);
      cache.set(key, entry);
      if (cache.size > MAX_CACHED) {
        cache.delete(cache.keys().next().value as string);
      }
    }
    const held = await entry.held.catch(() => null);
    if (held == null || !held.urls.has(url)) {
      /** A call that is still running may answer differently in a moment: an empty answer is not remembered. */
      if (held == null) {
        cache.delete(key);
      }
      return null;
    }
    const { server } = held;
    if (server == null || NEVER[server] === true) {
      return null;
    }
    const hosts = await imageHosts(server);
    return hosts != null && hostListed(url, hosts) ? hosts : null;
  };
}
