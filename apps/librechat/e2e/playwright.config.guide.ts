/**
 * The pictures of the guide (`docs/use`), taken from the mock head: invented data, light theme, English and Italian.
 * Run by hand after `npm run build`, never in CI: `npm run e2e:guide` writes them again over `docs/use/img/`.
 */
import './guide/env';
import { defineConfig, devices } from '@playwright/test';
import mock from './playwright.config.mock';
import { getE2EUser } from './setup/user';

/** An installation as one looks: its own name, no upstream footer, voices made centrally, so no agent builder in the rail. */
const installation = {
  APP_TITLE: 'Vera',
  CUSTOM_FOOTER: ' ',
  TENANT_ACCESS: JSON.stringify({
    owner: getE2EUser().email,
    agents: 'central',
    member: { voicePicker: true },
  }),
};

export default defineConfig({
  ...mock,
  testDir: 'guide/',
  webServer: (Array.isArray(mock.webServer) ? mock.webServer : []).map((server) => ({
    ...server,
    env: { ...server.env, ...installation } as Record<string, string>,
  })),
  retries: 0,
  reporter: [['list']],
  projects: [
    {
      name: 'chromium',
      /** The full browser, not the headless shell: the shell reports notifications as blocked whatever it is granted. */
      use: { ...devices['Desktop Chrome'], channel: 'chromium', deviceScaleFactor: 1 },
    },
  ],
});
