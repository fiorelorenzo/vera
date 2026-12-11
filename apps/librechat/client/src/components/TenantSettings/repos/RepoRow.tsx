import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleDashed, Trash2 } from 'lucide-react';
import { Button, StatusBadge } from '@librechat/client';
import { LOOK } from '~/components/Status/vocabulary';
import type { Look } from '~/components/Status/vocabulary';
import { useLocalize } from '~/hooks';
import { cn, formatWhen } from '~/utils';
import type { TranslationKeys } from '~/hooks';
import { ENTER } from '../ui';
import { RowMenu } from '../RowMenu';
import { useConnectAction } from '../github/useConnectAction';
import { Cell, GridRow } from '../models/Grid';
import { OfferEditor } from './Offered';
import { refusalText } from './refusal';
import type { ReturnTo } from '../useGithub';
import type { JobRef, Repo, RepoErrorCode, RepoState } from '../useRepos';

type Shown = { look: Look; text: TranslationKeys; busy?: boolean };

/** Colour, icon and words together, never one alone: every state is the shared `StatusBadge` with the shared vocabulary's look. */
const STATE: Record<RepoState, Shown> = {
  pending: { look: LOOK.waiting, text: 'com_tenant_settings_repos_state_pending' },
  cloning: { look: LOOK.waiting, text: 'com_tenant_settings_repos_state_cloning', busy: true },
  ready: { look: LOOK.done, text: 'com_tenant_settings_repos_state_ready' },
  failed: { look: LOOK.failed, text: 'com_tenant_settings_repos_state_failed' },
  removing: { look: LOOK.attention, text: 'com_tenant_settings_repos_state_removing', busy: true },
  unknown: { look: LOOK.unknown, text: 'com_tenant_settings_repos_state_unknown' },
};

export const ERROR_TEXT: Record<RepoErrorCode, TranslationKeys> = {
  auth: 'com_tenant_settings_repos_err_auth',
  not_found: 'com_tenant_settings_repos_err_not_found',
  network: 'com_tenant_settings_repos_err_network',
  app: 'com_tenant_settings_repos_err_app',
  conflict: 'com_tenant_settings_repos_err_conflict',
  busy: 'com_tenant_settings_repos_err_busy',
  failed: 'com_tenant_settings_repos_err_failed',
};

const SETUP_SOURCE: Record<'settings' | 'lockfile', TranslationKeys> = {
  settings: 'com_tenant_settings_repos_setup_settings',
  lockfile: 'com_tenant_settings_repos_setup_lockfile',
};

/** What the GitHub app is on a repository. */
function appState(repo: Repo, hasApp: boolean): Shown {
  if (!hasApp || repo.use.code === 'no_app') {
    return {
      look: { tone: 'neutral', icon: CircleDashed },
      text: 'com_tenant_settings_repos_app_none',
    };
  }
  if (repo.installed === true) {
    return { look: LOOK.done, text: 'com_tenant_settings_repos_app_yes' };
  }
  if (repo.installed === false) {
    return { look: LOOK.attention, text: 'com_tenant_settings_repos_app_no' };
  }
  return { look: LOOK.unknown, text: 'com_tenant_settings_repos_app_unknown' };
}

/** What the signed-in person can do with it, the service's own sentence as the reason, and a way to connect when that is the reason. */
function youState(repo: Repo): Shown {
  if (repo.use.allowed) return { look: LOOK.done, text: 'com_tenant_settings_repos_you_yes' };
  if (repo.use.code === 'read_only') {
    return { look: LOOK.unknown, text: 'com_tenant_settings_repos_you_readonly' };
  }
  if (repo.use.code === 'unreachable') {
    return { look: LOOK.unknown, text: 'com_tenant_settings_repos_you_unknown' };
  }
  return { look: LOOK.attention, text: 'com_tenant_settings_repos_you_no' };
}

/** One repository: its name over its address, how it stands and when it was last fetched, who is offered it, whether the app is on it, what you can do with it, and Remove. */
export function RepoRow({
  repo,
  hasApp,
  installUrl,
  onRemove,
  onRetry,
  statusKnown,
  roles,
  canChange,
  owner,
  offered = false,
  returnTo,
  onJob,
}: {
  repo: Repo;
  /** The installation has a GitHub app. */
  hasApp: boolean;
  /** Where the app is installed on an account (its install address); null when the installation has no app. */
  installUrl: string | null;
  onRemove: () => void;
  /** Asks again how the repository stands (only offered while the installation could not say). */
  onRetry: () => void;
  statusKnown: boolean;
  /** The roles a repository may be offered to (every role is all of them). */
  roles: string[];
  /** The person may change who is offered it and remove it (the server checks `settings.write`). */
  canChange: boolean;
  /** The administrator's table has an owner column: who the repository belongs to, drawn by the page. Absent, the column is not there. */
  owner?: ReactNode;
  /** A shared repository the person is only offered (their own page): it is the administrator's, so there is nothing to change or remove and no Remove is drawn. */
  offered?: boolean;
  /** Where connecting GitHub, from the row, comes back to: the person's Connections page or the administrator's area. */
  returnTo: ReturnTo;
  onJob: (job?: JobRef) => void;
}) {
  const [changing, setChanging] = useState(false);
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const connect = useConnectAction(returnTo);
  const shown = STATE[repo.state];
  const app = appState(repo, hasApp);
  const you = youState(repo);
  const unknown = repo.state === 'unknown';
  const setup = repo.setup;
  const reason = repo.error ? localize(ERROR_TEXT[repo.error.code] ?? ERROR_TEXT.failed) : null;
  const sentence =
    reason && repo.state === 'ready'
      ? localize('com_tenant_settings_repos_last_failed', { reason })
      : reason;
  const refusal = refusalText(repo, installUrl, localize);
  const mayConnect = repo.use.code === 'not_connected' || repo.use.code === 'expired';
  /** A personal repository is its owners' own: nobody changes who is offered it, and its owner removes it. A shared one is the administrator's. */
  const own = repo.owners !== undefined;
  const mayOffer = canChange && !own;
  const mayRemove = canChange || own;
  return (
    <GridRow
      columns={owner === undefined ? 'repos' : 'reposAll'}
      testId={`repo-${repo.name}`}
      state={repo.state}
      className={ENTER}
      panelId={`offer-${repo.name}`}
      panel={
        changing ? (
          <OfferEditor
            repo={repo}
            roles={roles}
            onClose={() => setChanging(false)}
            onDone={onJob}
          />
        ) : null
      }
    >
      <Cell label={localize('com_tenant_settings_repos_col_name')}>
        <p className="text-sm font-medium break-words">{repo.name}</p>
        <p className="text-text-secondary text-xs break-all">{repo.url}</p>
        <p className="text-text-secondary mt-1 text-xs">
          {setup ? (
            <>
              {setup.command ? (
                <code className="text-text-primary font-mono break-all">{setup.command}</code>
              ) : (
                localize('com_tenant_settings_repos_setup_none')
              )}
              {setup.source === 'none' ? null : (
                <span> ({localize(SETUP_SOURCE[setup.source])})</span>
              )}
            </>
          ) : (
            localize('com_tenant_settings_repos_setup_later')
          )}
        </p>
      </Cell>
      {owner === undefined ? null : (
        <Cell label={localize('com_tenant_settings_repos_col_owner')}>{owner}</Cell>
      )}
      <Cell label={localize('com_tenant_settings_repos_col_state')}>
        <StatusBadge {...shown.look} busy={shown.busy} label={localize(shown.text)} />
        {sentence ? (
          <p
            className={cn(
              'mt-0.5 text-xs',
              repo.state === 'ready' ? 'text-text-secondary' : 'text-text-primary',
            )}
          >
            {sentence}
          </p>
        ) : null}
        <p className="text-text-secondary mt-0.5 text-xs">
          {repo.fetchedAt
            ? localize('com_tenant_settings_repos_fetched_at', {
                when: formatWhen(repo.fetchedAt, i18n.language),
              })
            : localize('com_tenant_settings_repos_fetched_never')}
        </p>
        {unknown && !statusKnown ? (
          <Button type="button" variant="outline" className="mt-1.5 min-h-11" onClick={onRetry}>
            {localize('com_tenant_settings_retry')}
          </Button>
        ) : null}
      </Cell>
      <Cell label={localize('com_tenant_settings_repos_col_offered')}>
        <p className="text-sm break-words">
          {own
            ? localize(
                repo.mine === true
                  ? 'com_tenant_settings_repos_offer_you'
                  : 'com_tenant_settings_repos_offer_owners',
              )
            : (repo.roles?.join(', ') ?? localize('com_tenant_settings_repos_offer_everyone'))}
        </p>
      </Cell>
      <Cell label={localize('com_tenant_settings_repos_col_app')}>
        <StatusBadge {...app.look} busy={app.busy} label={localize(app.text)} />
      </Cell>
      <Cell label={localize('com_tenant_settings_repos_col_you')}>
        <StatusBadge {...you.look} busy={you.busy} label={localize(you.text)} />
        {refusal ? <p className="text-text-primary mt-0.5 text-xs break-words">{refusal}</p> : null}
        {mayConnect ? (
          <Button
            type="button"
            variant="outline"
            className="mt-1.5 min-h-11"
            loading={connect.busy}
            aria-label={localize('com_tenant_settings_repos_you_connect_named', {
              name: repo.name,
            })}
            onClick={connect.connect}
          >
            {localize(
              connect.busy ? 'com_tenant_github_going' : 'com_tenant_settings_repos_you_connect',
            )}
          </Button>
        ) : null}
        {connect.error || connect.unusable ? (
          <p className="text-status-error mt-1 text-xs" role="alert">
            {localize('com_tenant_settings_error')}
          </p>
        ) : null}
      </Cell>
      <Cell
        actions
        layout="row"
        note={
          mayRemove || offered ? null : (
            <p
              id={`repo-cannot-remove-${repo.name}`}
              className="text-text-secondary text-xs md:text-right"
            >
              {localize('com_tenant_settings_repos_cannot_remove')}
            </p>
          )
        }
      >
        {mayOffer ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            aria-expanded={changing}
            aria-controls={`offer-${repo.name}`}
            aria-label={localize('com_tenant_settings_repos_offer_change_named', {
              name: repo.name,
            })}
            onClick={() => setChanging(!changing)}
          >
            {localize('com_tenant_settings_repos_offer_change')}
          </Button>
        ) : null}
        {offered ? null : (
          <RowMenu
            subject={repo.name}
            testId={`repo-menu-${repo.name}`}
            items={[
              {
                id: 'remove',
                icon: Trash2,
                label: localize('com_tenant_settings_repos_remove_named', { name: repo.name }),
                destructive: true,
                disabled: repo.state === 'removing' || !mayRemove,
                onSelect: onRemove,
              },
            ]}
          />
        )}
      </Cell>
    </GridRow>
  );
}
