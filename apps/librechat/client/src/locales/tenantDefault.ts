/**
 * Product patch: the deployment's own language, as the server handed it over with the document
 * (`window.__LIBRECHAT_CONFIG__.defaultLocale`, `TENANT_DEFAULT_LOCALE`). It sits between a
 * person's own choice (cookie, then stored setting) and the browser's language, so a tenant
 * whose people all read one language opens in it whatever their browser says, and a person who
 * picked another one still gets theirs.
 *
 * Undefined when no server said (the Vite dev server, a deployment that sets none).
 */
export function getTenantDefaultLocale(): string | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }
  const value = window.__LIBRECHAT_CONFIG__?.defaultLocale;
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
