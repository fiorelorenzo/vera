import { injectTenantLocaleBootstrap } from './locale';
import { applyCspNonce } from '~/security/csp';

const SHELL =
  '<!DOCTYPE html><html lang="en-US"><head><title>LibreChat</title></head>' +
  '<body><div id="root"></div><script type="module" src="/assets/index.js"></script></body></html>';

describe('injectTenantLocaleBootstrap', () => {
  it('hands the default language to the client ahead of the app that reads it', () => {
    const html = injectTenantLocaleBootstrap(SHELL, 'it');

    expect(html).toContain('window.__LIBRECHAT_CONFIG__');
    expect(html).toContain('"defaultLocale":"it"');
    expect(html.indexOf('defaultLocale')).toBeLessThan(html.indexOf('/assets/index.js'));
  });

  it('leaves the shell alone when the deployment sets no default', () => {
    expect(injectTenantLocaleBootstrap(SHELL)).toBe(SHELL);
    expect(injectTenantLocaleBootstrap(SHELL, '')).toBe(SHELL);
    expect(injectTenantLocaleBootstrap(SHELL, '   ')).toBe(SHELL);
    expect(injectTenantLocaleBootstrap(SHELL, null)).toBe(SHELL);
  });

  it('does not stack when the shell is served through it twice', () => {
    const once = injectTenantLocaleBootstrap(SHELL, 'it');

    expect(injectTenantLocaleBootstrap(once, 'it')).toBe(once);
  });

  it('keeps a value that could close the script inert', () => {
    const html = injectTenantLocaleBootstrap(SHELL, 'it</script><script>alert(1)</script>');

    expect(html).not.toContain('</script><script>alert');
    expect(html).toContain('\\u003c/script');
  });

  it('is stamped with the CSP nonce like the other injected scripts', () => {
    const html = applyCspNonce(injectTenantLocaleBootstrap(SHELL, 'it'), 'abc123');

    expect(html).toMatch(/<script[^>]*nonce="abc123"[^>]*>window\.__LIBRECHAT_CONFIG__/);
  });
});
