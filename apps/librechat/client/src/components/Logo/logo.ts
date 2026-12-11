/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * What a logo is for the page (LOR-785, `docs/design/DECISIONS.md` 2026-10-30): a reference to a connector or to a site, the address the
 * head answers it at, and the picture fetched with the session and kept as a data URL (an `<img src>` cannot carry the session, and a data
 * URL needs no object URL to revoke). The page never asks a site or a connector for its picture: the head's own origin serves it, from
 * what the install fetched from that one site or server. A reference with no picture (a 404, a type that is not an image, a failure) is
 * `null`, and `Logo` draws the letter mark.
 *
 * The one resolver the wizards (LOR-772 to LOR-774) call is `<Logo logo={...} name={...} />` with a `LogoRef`; a new kind of reference is a
 * new case of `LogoRef` and of `logoUrl`.
 */
import { useQuery } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { OwnTool } from './ownTools';

export type LogoRef =
  /** A connector of the tenant, by its name (`servers[].name`): the Settings area's and a voice's connectors. */
  | { kind: 'connector'; name: string }
  /** A site a browser profile is signed in to (`accounts[].host` of the Browsers area), by the profile's name. */
  | { kind: 'profile-site'; profile: string; host: string }
  /** A site a profile has open or just visited, in the browser panel (the live service's), by the mount's name. */
  | { kind: 'tab-site'; profile: string; host: string }
  /** A connector of the product's catalog (LOR-772), by its id: the logo the product ships with it. */
  | { kind: 'catalog'; id: string }
  /** One of Vera's own tools (memory, dispatch, pages, ...), by what it is: the page draws an icon of its own icon set (`ownTools.ts`), nothing is fetched. */
  | { kind: 'own'; tool: OwnTool }
  /** A picture the page already holds as a data URL (a server's declared icon found while an address is probed): nothing is fetched. */
  | { kind: 'image'; src: string };

/** The address the head answers a logo at, or `null` for a picture the page holds already. */
export function logoUrl(logo: LogoRef): string | null {
  const base = `${apiBaseUrl()}/api/tenant`;
  switch (logo.kind) {
    case 'image':
    case 'own':
      return null;
    case 'catalog':
      return `${base}/settings/connectors/catalog/${encodeURIComponent(logo.id)}/logo`;
    case 'connector':
      return `${base}/settings/logos/connector/${encodeURIComponent(logo.name)}`;
    case 'profile-site':
      return `${base}/settings/logos/site/${encodeURIComponent(logo.profile)}/${encodeURIComponent(logo.host)}`;
    case 'tab-site':
      return `${base}/browser/logo/${encodeURIComponent(logo.profile)}/${encodeURIComponent(logo.host)}`;
  }
}

const IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/x-icon',
  'image/svg+xml',
]);

const toDataUrl = (blob: Blob) =>
  new Promise<string | null>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });

/** The picture as a data URL, or `null` for no logo: an error status, a type that is not an image, anything that fails. */
export async function fetchLogo(url: string): Promise<string | null> {
  try {
    const response = await request.getResponse<ArrayBuffer>(url, { responseType: 'arraybuffer' });
    const type = String(response.headers?.['content-type'] ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (response.status !== 200 || !IMAGE_TYPES.has(type) || !(response.data?.byteLength > 0)) {
      return null;
    }
    return await toDataUrl(new Blob([response.data], { type }));
  } catch {
    return null;
  }
}

/**
 * The picture of a logo, shared by every place that draws the same one: `undefined` while it is still being fetched (the tile draws nothing yet,
 * so a letter never flashes before the picture), `null` for good when there is none, else the data URL.
 */
export function useLogo(logo: LogoRef | null | undefined): string | null | undefined {
  const held = logo?.kind === 'image' && logo.src.startsWith('data:image/') ? logo.src : null;
  const url = logo == null ? null : logoUrl(logo);
  const { data } = useQuery<string | null>(['logo', url], () => fetchLogo(url as string), {
    enabled: url !== null,
    retry: false,
    staleTime: 5 * 60_000,
    cacheTime: 30 * 60_000,
    refetchOnWindowFocus: false,
  });
  if (held !== null) return held;
  return url === null ? null : data;
}

export type LogoColors = { fg: string; bg: string; ring: string };
/** The tenant's `brand.palette`: a hue by name, a light triple and a dark one. */
export type LogoPaletteMap = Record<string, LogoColors & { dark?: LogoColors }>;

/**
 * The hue a letter mark is drawn in: one of the palette's own, by name, chosen from the thing's name so that it is the same one
 * everywhere and on every visit. `null` when there is no palette to choose from (the mark is then the neutral tile).
 */
export function hueFor(key: string, palette: LogoPaletteMap | undefined): string | null {
  const hues = Object.keys(palette ?? {}).sort();
  if (hues.length === 0) {
    return null;
  }
  let hash = 0;
  for (const char of Array.from(key.trim().toLowerCase())) {
    hash = (Math.imul(hash, 31) + (char.codePointAt(0) ?? 0)) >>> 0;
  }
  return hues[hash % hues.length];
}
