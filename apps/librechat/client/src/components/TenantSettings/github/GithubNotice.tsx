import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { Callout } from '../ui';
import type { GithubReturn } from './useGithubReturn';

/** What each reason the head's callback gives says, in words. A reason this list does not know is worded as a failure, never shown raw. */
const REASON: Record<string, TranslationKeys> = {
  bad_state: 'com_tenant_github_reason_bad_state',
  denied: 'com_tenant_github_reason_denied',
  unreachable: 'com_tenant_github_reason_unreachable',
  no_app: 'com_tenant_github_reason_no_app',
  app_exists: 'com_tenant_github_reason_app_exists',
  failed: 'com_tenant_github_reason_failed',
};

const SAID = {
  app: 'com_tenant_github_return_app',
  connected: 'com_tenant_github_return_connected',
  installed: 'com_tenant_github_return_installed',
} as const;

/** The one line of a return from GitHub: what was done, or what did not finish and what to do. Icon, colour and words. */
export function GithubNotice({ notice }: { notice: GithubReturn }) {
  const localize = useLocalize();
  if (notice.kind === 'error') {
    const reason = localize(
      Object.hasOwn(REASON, notice.reason) ? REASON[notice.reason] : REASON.failed,
    );
    return (
      <div className="mb-4" data-testid="github-notice" data-kind="error">
        <Callout tone="error" icon role="alert">
          {localize('com_tenant_github_return_error', { reason })}
        </Callout>
      </div>
    );
  }
  return (
    <div className="mb-4" data-testid="github-notice" data-kind={notice.kind}>
      <Callout tone={notice.kind === 'installed' ? 'info' : 'ok'} icon role="status">
        {localize(SAID[notice.kind])}
      </Callout>
    </div>
  );
}
