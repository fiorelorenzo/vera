/**
 * TENANT-ONLY. Where `generate_picture` can make a picture: the installation's routes, rendered into `TENANT_PICTURE_ROUTES` in the
 * order to try them (`src/providers/picture-routes.mjs`). A route names the variable that holds its key, never the key.
 */

export type PictureRouteKind =
  | 'subscription'
  | 'openai'
  | 'openai-compatible'
  | 'vertex'
  | 'google';

export interface PictureRoute {
  kind: PictureRouteKind;
  providerId: string;
  /** What the person reads: the provider's own label. */
  label: string;
  model: string;
  /** `subscription`: the LibreChat endpoint of the plan, which the provider map files its models under. */
  endpoint?: string;
  baseURL?: string;
  keyEnv?: string;
  /** `vertex`: `eu` or `global`. */
  location?: string;
  /** Who may spend this route's key, when its provider declares `grants`: emails and `role:<name>`; administrators always may. */
  grants?: string[];
  /** US dollars for one square picture by quality; `listed` is false where the model has no listed price and one is assumed. */
  price?: { listed: boolean; usd: Record<'low' | 'medium' | 'high', number> };
}

const KINDS: Readonly<Record<PictureRouteKind, true>> = {
  subscription: true,
  openai: true,
  'openai-compatible': true,
  vertex: true,
  google: true,
};

const isRoute = (value: unknown): value is PictureRoute => {
  if (value == null || typeof value !== 'object') {
    return false;
  }
  const route = value as Partial<PictureRoute>;
  return (
    typeof route.kind === 'string' &&
    Object.prototype.hasOwnProperty.call(KINDS, route.kind) &&
    typeof route.providerId === 'string' &&
    typeof route.label === 'string' &&
    typeof route.model === 'string'
  );
};

/** The routes of this installation; none when no voice makes pictures, or the variable cannot be read. */
export function pictureRoutesFrom(
  raw: string | undefined = process.env.TENANT_PICTURE_ROUTES,
): PictureRoute[] {
  if (raw == null || raw === '') {
    return [];
  }
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter(isRoute) : [];
  } catch {
    return [];
  }
}
