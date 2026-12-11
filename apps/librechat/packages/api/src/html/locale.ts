import { injectBootstrapConfig } from './bootstrap';

const TENANT_LOCALE_SENTINEL = 'data-librechat-tenant-locale="true"';

/**
 * Emits the deployment's default language with the HTML shell.
 *
 * Product patch: the client picks its language from the cookie, then the stored choice, then
 * the browser's. A deployment whose people all read one language (a company tenant) needs the
 * default to be its own, not the browser's, and the client cannot know it before it has
 * fetched anything. The server knows when it serves the document, so it says so, ahead of the
 * app's own scripts, and the client reads it between the stored choice and the browser's
 * language. A person's own choice still wins.
 *
 * Nothing is injected when the deployment sets no default, so an absent value means "no
 * server said" and the browser's language stands, as it did before.
 */
export const injectTenantLocaleBootstrap = (html: string, locale?: string | null): string => {
  const defaultLocale = locale?.trim();
  if (!defaultLocale) {
    return html;
  }
  return injectBootstrapConfig(html, {
    sentinel: TENANT_LOCALE_SENTINEL,
    values: { defaultLocale },
  });
};
