/**
 * The sites whose pictures a person always wants shown in a card. A person's own choice, kept on their record and read by the
 * picture route: a picture of one of them is fetched without a press, and a redirect off it is not followed.
 */
import { logger } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { IUser } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types';

export const MAX_PICTURE_SITES = 100;

/** A host name as `URL.hostname` writes it: no scheme, port, path or wildcard. */
const SITE = /^(?=.{1,253}$)[a-z0-9_-]+(\.[a-z0-9_-]+)*$/;

export function isSiteName(value: unknown): value is string {
  return typeof value === 'string' && SITE.test(value);
}

export interface PictureSiteStore {
  getUserById: (id: string, fields: string) => Promise<IUser | null>;
  addUserPictureSite: (userId: string, site: string) => Promise<IUser | null>;
  removeUserPictureSite: (userId: string, site: string) => Promise<IUser | null>;
}

export async function pictureSitesOf(
  getUserById: PictureSiteStore['getUserById'],
  userId: string,
): Promise<string[]> {
  const user = await getUserById(userId, 'personalization.pictureSites');
  return user?.personalization?.pictureSites ?? [];
}

type SiteRequest = Omit<ServerRequest, 'body' | 'user' | 'params'> & {
  body?: { site?: unknown };
  params: { site?: string };
  user?: IUser;
};

type SiteHandler = (req: SiteRequest, res: Response) => Promise<Response>;

export function createPictureSiteHandlers(store: PictureSiteStore): {
  list: SiteHandler;
  add: SiteHandler;
  remove: SiteHandler;
} {
  const handle =
    (run: (userId: string, req: SiteRequest, res: Response) => Promise<Response>): SiteHandler =>
    async (req, res) => {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ message: 'Unauthorized' });
      }
      try {
        return await run(userId, req, res);
      } catch (error) {
        logger.error('[surfaces] could not change the picture sites:', error);
        return res.status(500).json({ code: 'SURFACE_UNAVAILABLE' });
      }
    };
  const sitesOf = (user: IUser | null): string[] => user?.personalization?.pictureSites ?? [];

  return {
    list: handle(async (userId, _req, res) =>
      res.json({ sites: await pictureSitesOf(store.getUserById, userId) }),
    ),
    add: handle(async (userId, req, res) => {
      const site = req.body?.site;
      if (!isSiteName(site)) {
        return res.status(400).json({ code: 'BAD_REQUEST' });
      }
      const held = await pictureSitesOf(store.getUserById, userId);
      if (!held.includes(site) && held.length >= MAX_PICTURE_SITES) {
        return res.status(400).json({ code: 'TOO_MANY_SITES' });
      }
      return res.json({ sites: sitesOf(await store.addUserPictureSite(userId, site)) });
    }),
    remove: handle(async (userId, req, res) => {
      const site = req.params.site;
      if (!isSiteName(site)) {
        return res.status(400).json({ code: 'BAD_REQUEST' });
      }
      return res.json({ sites: sitesOf(await store.removeUserPictureSite(userId, site)) });
    }),
  };
}
