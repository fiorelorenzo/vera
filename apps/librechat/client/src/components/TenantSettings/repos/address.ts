import type { TranslationKeys } from '~/hooks';

/**
 * The head's mirror of the rule the installation judges a repository address by (`packages/core/repo-url.mjs`): an https address of
 * `<host>/<owner>/<repo>` on GitHub or the one host the operator configured, and nothing more. It is only here so a person sees
 * the first rule they broke while they type; the Settings service is the judge and its refusal is shown in its own words.
 */

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

export type RuleId = 'https' | 'host' | 'name';
/** `wait`: not judged yet (nothing typed, or an earlier rule is broken). */
export type RuleState = 'ok' | 'bad' | 'wait';
export type Rule = { id: RuleId; state: RuleState; why?: TranslationKeys };

export type AddressCheck = {
  rules: Rule[];
  /** The folder name the clone will get, once every rule holds. */
  name: string | null;
  ok: boolean;
};

const WAITING: Rule[] = [
  { id: 'https', state: 'wait' },
  { id: 'host', state: 'wait' },
  { id: 'name', state: 'wait' },
];

const ruleAt = (rule: Rule, at: number, index: number, why: TranslationKeys): Rule => {
  if (at < index) return { ...rule, state: 'ok' };
  return at === index ? { ...rule, state: 'bad', why } : rule;
};

const broken = (index: number, why: TranslationKeys): AddressCheck => ({
  rules: WAITING.map((rule, at) => ruleAt(rule, at, index, why)),
  name: null,
  ok: false,
});

const hasControl = (text: string) =>
  [...text].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);

export function checkAddress(text: string, hosts: string[]): AddressCheck {
  const raw = text.trim();
  if (raw === '') {
    return { rules: WAITING, name: null, ok: false };
  }
  if (/\s/.test(raw) || hasControl(raw)) {
    return broken(0, 'com_tenant_settings_repos_why_spaces');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return broken(0, 'com_tenant_settings_repos_why_not_url');
  }
  if (url.protocol !== 'https:') {
    return broken(0, 'com_tenant_settings_repos_why_not_https');
  }
  if (
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    return broken(0, 'com_tenant_settings_repos_why_extras');
  }
  if (!hosts.includes(url.hostname)) {
    return broken(1, 'com_tenant_settings_repos_why_host');
  }
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length !== 2) {
    return broken(2, 'com_tenant_settings_repos_why_shape');
  }
  const repo = parts[1].replace(/\.git$/, '');
  if (!OWNER.test(parts[0]) || !REPO.test(repo) || repo === '.' || repo === '..') {
    return broken(2, 'com_tenant_settings_repos_why_name');
  }
  return {
    rules: WAITING.map((rule) => ({ ...rule, state: 'ok' as const })),
    name: repo,
    ok: true,
  };
}
