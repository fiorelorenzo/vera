import type { TranslationKeys } from '~/hooks';
import type { Repo } from '../useRepos';

/**
 * The sentence under a repository the signed-in person cannot use, worded here from the service's `use.code`, the repository, the host and the app's install
 * link. The service's own `use.message` is English, for the agents and the logs; the page never draws it.
 */

type Keys = { plain: TranslationKeys; withLink?: TranslationKeys };

const SENTENCE: Record<string, Keys> = {
  no_app: { plain: 'com_tenant_settings_repos_use_no_app' },
  not_connected: { plain: 'com_tenant_settings_repos_use_not_connected' },
  expired: { plain: 'com_tenant_settings_repos_use_expired' },
  not_installed: {
    plain: 'com_tenant_settings_repos_use_not_installed',
    withLink: 'com_tenant_settings_repos_use_not_installed_link',
  },
  no_push: { plain: 'com_tenant_settings_repos_use_no_push' },
  read_only: {
    plain: 'com_tenant_settings_repos_use_read_only',
    withLink: 'com_tenant_settings_repos_use_read_only_link',
  },
  unreachable: { plain: 'com_tenant_settings_repos_use_unreachable' },
};

/** `owner/name` and the host of a repository's address; null when it is not the `https://<host>/<owner>/<name>` shape the service keeps. */
function addressOf(url: string): { host: string; full: string; owner: string } | null {
  try {
    const parsed = new URL(url);
    const [owner, name] = parsed.pathname.split('/').filter(Boolean);
    if (!owner || !name) return null;
    return { host: parsed.host, full: `${owner}/${name.replace(/\.git$/, '')}`, owner };
  } catch {
    return null;
  }
}

type Localize = (key: TranslationKeys, values?: Record<string, string>) => string;

/**
 * The refusal of a repository in the person's language, or null when the code has no sentence (an allowed repository, a code this page does not know).
 * `installUrl` is the app's install address (null where the installation has no app): a refusal that tells the person to ask an owner to install the
 * app carries it, a read-only sentence only where the app is on the repository's own host.
 */
export function refusalText(
  repo: Pick<Repo, 'url' | 'use'>,
  installUrl: string | null,
  localize: Localize,
): string | null {
  if (repo.use.allowed) return null;
  const keys = SENTENCE[repo.use.code];
  if (!keys) return null;
  const where = addressOf(repo.url);
  const values = {
    repo: where?.full ?? repo.url,
    owner: where?.owner ?? '',
    link: installUrl ?? '',
  };
  let sameHost = false;
  if (installUrl && where) {
    try {
      sameHost = new URL(installUrl).host === where.host;
    } catch {
      sameHost = false;
    }
  }
  const linked = keys.withLink && installUrl && (repo.use.code === 'not_installed' || sameHost);
  return localize(linked && keys.withLink ? keys.withLink : keys.plain, values);
}
