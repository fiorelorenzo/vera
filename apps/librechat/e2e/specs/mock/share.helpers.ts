/**
 * Sharing under the tenant layer the mock head runs with (LOR-1471): a link is never public, so a
 * reader is a listed colleague, signed in a browser of their own and granted the link.
 */
import { expect } from '@playwright/test';
import type { Browser, BrowserContext, BrowserContextOptions, Page } from '@playwright/test';
import { getSecondaryE2EUser } from '../../setup/users.mock';
import cleanupUser from '../../setup/cleanupUser';
import { getAccessToken, requestJson } from './helpers';

export type ColleagueShare = {
  shareId: string;
  /** The colleague's signed-in context; the caller closes it. */
  reader: BrowserContext;
  /** The colleague's bearer token, for a read through `reader.request`. */
  readerToken: string;
};

export async function shareWithColleague(
  page: Page,
  browser: Browser,
  conversationId: string,
  options: BrowserContextOptions = {},
): Promise<ColleagueShare> {
  const colleague = getSecondaryE2EUser();
  await cleanupUser(colleague);
  const reader = await browser.newContext({
    ...options,
    storageState: { cookies: [], origins: [] },
  });
  const registered = await reader.request.post('/api/auth/register', {
    data: { ...colleague, confirm_password: colleague.password },
  });
  expect(registered.ok()).toBe(true);
  const signedIn = await reader.request.post('/api/auth/login', {
    data: { email: colleague.email, password: colleague.password },
  });
  expect(signedIn.ok()).toBe(true);
  const session = (await signedIn.json()) as {
    token: string;
    user: { id?: string; _id?: string };
  };

  const token = await getAccessToken(page);
  const link = await requestJson<{ _id: string; shareId: string }>(page, {
    path: `/api/share/${conversationId}`,
    token,
    method: 'POST',
    body: {},
  });
  await requestJson(page, {
    path: `/api/permissions/sharedLink/${link._id}`,
    token,
    method: 'PUT',
    body: {
      updated: [
        {
          type: 'user',
          id: session.user.id ?? session.user._id,
          accessRoleId: 'sharedLink_viewer',
        },
      ],
      removed: [],
      public: false,
    },
  });
  return { shareId: link.shareId, reader, readerToken: session.token };
}
