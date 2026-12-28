/**
 * TENANT-ONLY. Every page of the guide the head opens from the place it is about, and nowhere else is a page named: the
 * documentation check (`deploy/ci/docs-check.mjs`) reads this file and fails on a page that does not exist.
 */
export const GUIDE_PLACES = {
  approvals: 'use/asking-and-approving',
  'first-chat': 'use/first-chat',
  memory: 'use/memory',
  files: 'use/files',
  schedules: 'use/schedules-and-watches',
  account: 'use/your-settings',
  device: 'use/your-settings',
  'who-is-in': 'use/your-settings',
  'my-connections': 'use/connected-accounts',
  'my-models': 'use/models-and-usage',
  data: 'use/your-data',
  voices: 'administer/voices',
  skills: 'administer/skills',
  connections: 'administer/connectors',
  code: 'administer/vera-code',
  outside: 'administer/access-from-outside',
  models: 'administer/models-and-plans',
  people: 'administer/people-and-roles',
  login: 'administer/how-people-sign-in',
  mail: 'administer/sending-mail',
  features: 'administer/features',
  storage: 'administer/storage',
  backup: 'administer/backup-and-updates',
  updates: 'administer/backup-and-updates',
} as const;

export type GuidePlace = keyof typeof GUIDE_PLACES;

export function isGuidePlace(id: string): id is GuidePlace {
  return Object.prototype.hasOwnProperty.call(GUIDE_PLACES, id);
}
