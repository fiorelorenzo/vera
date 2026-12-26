import { useState } from 'react';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { Block, Callout, card } from '../ui';
import { problemText } from '../useTenantSettings';
import { State } from './blocks';
import { useCodeWrite } from './useCodeAdmin';
import type { CodeChecks } from './useCodeAdmin';
import type { CodeConfig } from './model';
import GitHubApp from './GitHubApp';

function TokenForm({ project, onJob }: { project: string; onJob: (id: string) => void }) {
  const localize = useLocalize();
  const [value, setValue] = useState('');
  const [open, setOpen] = useState(false);
  const save = useCodeWrite<{ value: string }>(`projects/${project}/token`, onJob);
  if (!open) {
    return (
      <Button variant="outline" className="min-h-11" onClick={() => setOpen(true)}>
        {localize('com_tenant_settings_code_token_add')}
      </Button>
    );
  }
  return (
    <form
      className="flex w-full flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const sent = value;
        setValue('');
        save.mutate({ value: sent }, { onSuccess: () => setOpen(false) });
      }}
    >
      <div className="flex flex-wrap gap-2">
        <Input
          type="password"
          autoComplete="new-password"
          aria-label={localize('com_tenant_settings_code_token_of', { project })}
          className="h-11 min-w-0 flex-1"
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        <Button
          type="submit"
          variant="submit"
          className="min-h-11"
          disabled={save.isLoading || value.trim() === ''}
        >
          {localize('com_tenant_settings_code_token_save')}
        </Button>
      </div>
      <p className="text-text-secondary text-xs">
        {localize('com_tenant_settings_code_token_permissions')}
      </p>
      {save.error ? (
        <Callout tone="error" icon>
          {problemText(save.error)}
        </Callout>
      ) : null}
    </form>
  );
}

const TOKEN_PROBLEMS: Record<string, TranslationKeys> = {
  token_refused: 'com_tenant_settings_code_token_refused',
  token_no_repo: 'com_tenant_settings_code_token_no_repo',
  token_no_write: 'com_tenant_settings_code_token_no_write',
  token_missing: 'com_tenant_settings_code_token_missing',
};

/** The two identities on GitHub: the App the runs work with, and each project's token that checks, merges and releases. */
export default function GitHubSetup({
  draft,
  checks,
  reading,
  onJob,
}: {
  draft: CodeConfig;
  reading: boolean;
  checks: CodeChecks | undefined;
  onJob: (id: string) => void;
}) {
  const localize = useLocalize();
  const projects = draft.projects ?? [];
  return (
    <>
      <GitHubApp app={draft.githubApp} checks={checks} forRuns reading={reading} onJob={onJob} />
      {projects.length > 0 ? (
        <Block
          title={localize('com_tenant_settings_code_delivery_title')}
          help={localize('com_tenant_settings_code_delivery_help')}
        >
          <div className={card}>
            {projects.map((project) => (
              <div key={project.id} className="flex flex-col gap-2 py-3">
                <p className="text-sm font-medium">{project.id}</p>
                {checks?.github.repositories
                  .filter((each) => each.project === project.id)
                  .map((each) => (
                    <div key={each.repo} className="flex flex-col gap-1">
                      <span className="text-text-secondary text-xs break-all">{each.repo}</span>
                      <span className="flex flex-wrap gap-x-4 gap-y-1">
                        {each.installed === null ? null : (
                          <State ok={each.installed}>
                            {localize(
                              each.installed
                                ? 'com_tenant_settings_code_installed'
                                : 'com_tenant_settings_code_not_installed',
                            )}
                          </State>
                        )}
                        {each.protected === null ? null : (
                          <State ok={each.protected}>
                            {localize(
                              each.protected
                                ? 'com_tenant_settings_code_protected'
                                : 'com_tenant_settings_code_unprotected',
                            )}
                          </State>
                        )}
                        {each.token === 'ok' ? (
                          <State ok>{localize('com_tenant_settings_code_token_ok')}</State>
                        ) : null}
                        {each.token && Object.hasOwn(TOKEN_PROBLEMS, each.token) ? (
                          <State ok={false}>{localize(TOKEN_PROBLEMS[each.token])}</State>
                        ) : null}
                      </span>
                      {each.installed === false ? (
                        <a
                          className="text-link text-xs underline"
                          href="https://github.com/settings/installations"
                          target="_blank"
                          rel="noreferrer"
                        >
                          {localize('com_tenant_settings_code_install_on_github')}
                        </a>
                      ) : null}
                    </div>
                  ))}
                <div>
                  <TokenForm project={project.id} onJob={onJob} />
                </div>
              </div>
            ))}
          </div>
        </Block>
      ) : null}
    </>
  );
}
