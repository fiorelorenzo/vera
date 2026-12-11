import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Building2,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  ExternalLink,
  User,
} from 'lucide-react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { InlineMark } from '~/components/Loading';
import { cn, formatWhen } from '~/utils';
import { Block, Callout, DANGER, card } from '../ui';
import { problemText } from '../useTenantSettings';
import { Cell, Grid, GridRow } from '../models/Grid';
import type { AppErrorCode, GithubAnswer, GithubApp as App, Installation } from '../useGithub';
import { CreateApp } from './CreateApp';
import { RemoveAppDialog } from './RemoveAppDialog';
import { httpsUrl } from './links';

const LINK =
  'inline-flex min-h-11 items-center gap-1.5 text-sm font-medium text-text-primary underline underline-offset-2';
const BUTTON_LINK =
  'inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-border-medium px-3 text-sm font-medium text-text-primary hover:bg-surface-hover';

const ERROR_TEXT: Record<AppErrorCode, TranslationKeys> = {
  auth: 'com_tenant_github_err_auth',
  network: 'com_tenant_github_err_network',
  failed: 'com_tenant_github_err_failed',
};

/**
 * The installation's one GitHub app, at the top of Repositories: whether there is one and whether GitHub still answers for it (state in an
 * icon and in words, never colour alone), where it is installed, and the two things an administrator does to it: create it (a form that
 * sends them to GitHub) and remove it here. A person who may not create it is told who can.
 */
export function GithubApp({
  answer,
  checking,
  error,
  onCheck,
}: {
  answer?: GithubAnswer;
  /** A check the person asked for is running. */
  checking: boolean;
  error: unknown;
  onCheck: () => void;
}) {
  const localize = useLocalize();
  const title = localize('com_tenant_github_app_title');
  const help = localize('com_tenant_github_app_help');

  if (!answer) {
    return (
      <Block title={title} help={help}>
        <Callout tone="error" icon>
          {problemText(error) || localize('com_tenant_settings_unavailable')}
        </Callout>
      </Block>
    );
  }
  if (!answer.enabled) return null;

  return (
    <Block title={title} help={help}>
      {answer.app ? (
        <AppCard answer={answer} app={answer.app} checking={checking} onCheck={onCheck} />
      ) : (
        <div className={cn(card, 'py-3')} data-testid="github-app" data-state="none">
          <p className="text-text-secondary flex items-center gap-1.5 text-sm font-medium">
            <CircleDashed aria-hidden="true" className="h-4 w-4 shrink-0" />
            <span>{localize('com_tenant_github_none')}</span>
          </p>
          <p className="text-text-secondary mt-0.5 text-xs">
            {localize(
              answer.canManageApp
                ? 'com_tenant_github_none_what_admin'
                : 'com_tenant_github_none_what_member',
              { host: answer.host },
            )}
          </p>
          {answer.canManageApp ? <CreateApp host={answer.host} /> : null}
        </div>
      )}
    </Block>
  );
}

function AppCard({
  answer,
  app,
  checking,
  onCheck,
}: {
  answer: GithubAnswer;
  app: App;
  checking: boolean;
  onCheck: () => void;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const [removing, setRemoving] = useState(false);
  const ok = app.state === 'ok';
  const Icon = ok ? CircleCheck : CircleAlert;
  const htmlUrl = httpsUrl(app.htmlUrl);
  const installUrl = httpsUrl(app.installUrl);
  const installs = app.installations;
  let installsView: ReactNode;
  if (installs === null) {
    installsView = (
      <Callout tone="info" icon>
        {localize('com_tenant_github_inst_unknown')}
      </Callout>
    );
  } else if (installs.length === 0) {
    installsView = (
      <Callout tone="warn" icon>
        {localize('com_tenant_github_inst_none')}
      </Callout>
    );
  } else {
    installsView = (
      <Grid
        label={localize('com_tenant_github_inst_title')}
        columns="installs"
        testId="github-installations-grid"
        headers={[
          { id: 'account', label: localize('com_tenant_github_inst_col_account') },
          { id: 'type', label: localize('com_tenant_github_inst_col_type') },
          { id: 'repos', label: localize('com_tenant_github_inst_col_repos') },
          { id: 'actions', label: localize('com_tenant_settings_repos_col_actions') },
        ]}
      >
        {installs.map((install) => (
          <InstallRow key={install.id} install={install} />
        ))}
      </Grid>
    );
  }

  return (
    <>
      <div className={cn(card, 'py-3')} data-testid="github-app" data-state={app.state}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-[1_1_16rem]">
            <p
              className={cn(
                'flex items-center gap-1.5 text-sm font-medium',
                ok ? 'text-status-success' : 'text-status-error',
              )}
            >
              {checking ? (
                <InlineMark className="shrink-0" />
              ) : (
                <Icon aria-hidden="true" className="h-4 w-4 shrink-0" />
              )}
              <span>
                {localize(ok ? 'com_tenant_github_app_ok' : 'com_tenant_github_app_failed')}
              </span>
            </p>
            <p className="mt-1 text-sm font-medium break-words">
              {htmlUrl ? (
                <a
                  href={htmlUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-h-11 items-center gap-1.5 underline underline-offset-2"
                >
                  {app.name}
                  <ExternalLink aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                  <span className="sr-only">{localize('com_tenant_github_opens_new_tab')}</span>
                </a>
              ) : (
                app.name
              )}
            </p>
            <p className="text-text-secondary mt-0.5 text-xs break-words">
              {localize('com_tenant_github_app_owner', {
                owner: app.ownerLogin,
                when: formatWhen(app.createdAt, i18n.language),
              })}
            </p>
            {ok ? null : (
              <p className="text-text-primary mt-1 text-xs break-words">
                {localize(ERROR_TEXT[app.error?.code ?? 'failed'] ?? ERROR_TEXT.failed)}
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={checking}
              onClick={onCheck}
            >
              {localize('com_tenant_github_check')}
            </Button>
            {answer.canManageApp ? (
              <Button
                type="button"
                variant="outline"
                className={DANGER}
                onClick={() => setRemoving(true)}
              >
                {localize('com_tenant_github_remove')}
              </Button>
            ) : null}
          </div>
        </div>
      </div>

      <div className="mt-4" data-testid="github-installations">
        <h4 className="mb-1.5 text-sm font-semibold">{localize('com_tenant_github_inst_title')}</h4>
        {installsView}
        {installUrl ? (
          <div className="mt-2">
            <a
              href={installUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={LINK}
              data-testid="github-install-link"
            >
              {localize(
                installs && installs.length > 0
                  ? 'com_tenant_github_install_another'
                  : 'com_tenant_github_install',
              )}
              <ExternalLink aria-hidden="true" className="h-4 w-4 shrink-0" />
              <span className="sr-only">{localize('com_tenant_github_opens_new_tab')}</span>
            </a>
            <p className="text-text-secondary text-xs">
              {localize('com_tenant_github_install_approve')}
            </p>
          </div>
        ) : null}
      </div>
      {removing ? <RemoveAppDialog name={app.name} onClose={() => setRemoving(false)} /> : null}
    </>
  );
}

function InstallRow({ install }: { install: Installation }) {
  const localize = useLocalize();
  const org = install.type === 'Organization';
  const TypeIcon = org ? Building2 : User;
  const manage = httpsUrl(install.manageUrl);
  return (
    <GridRow columns="installs" testId={`install-${install.account}`} state={install.selection}>
      <Cell label={localize('com_tenant_github_inst_col_account')}>
        <p className="text-sm font-medium break-all">{install.account}</p>
      </Cell>
      <Cell label={localize('com_tenant_github_inst_col_type')}>
        <p className="flex items-center gap-1.5 text-sm">
          <TypeIcon aria-hidden="true" className="text-text-secondary h-4 w-4 shrink-0" />
          <span>
            {localize(org ? 'com_tenant_github_inst_org' : 'com_tenant_github_inst_user')}
          </span>
        </p>
      </Cell>
      <Cell label={localize('com_tenant_github_inst_col_repos')}>
        <p className="text-sm">
          {localize(
            install.selection === 'all'
              ? 'com_tenant_github_inst_all'
              : 'com_tenant_github_inst_selected',
          )}
        </p>
      </Cell>
      <Cell actions>
        {manage ? (
          <a
            href={manage}
            target="_blank"
            rel="noopener noreferrer"
            className={BUTTON_LINK}
            aria-label={localize('com_tenant_github_inst_manage_named', {
              account: install.account,
            })}
          >
            {localize('com_tenant_github_inst_manage')}
            <ExternalLink aria-hidden="true" className="h-4 w-4 shrink-0" />
          </a>
        ) : null}
      </Cell>
    </GridRow>
  );
}
