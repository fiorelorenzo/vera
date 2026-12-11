import { useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleCheck, Lock, Globe, RefreshCw, Users } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { Loading } from '~/components/Loading';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn, formatWhen } from '~/utils';
import { CONTROL, Callout, FormRow, SAVE, StepDialog } from '../ui';
import { errorCode, errorStatus, problemText } from '../useTenantSettings';
import { useAddOwnRepos, useCheckReachableAgain, useReachableRepos, useRepos } from '../useRepos';
import type { JobRef, ReachableMark, ReachableRepo } from '../useRepos';
import { checkAddress } from './address';

/** Added and Shared are marks, not choices: the person has them already, so there is nothing to tick. Colour, icon and words together. */
const MARK: Record<
  Exclude<ReachableMark, 'available'>,
  { icon: LucideIcon; tone: string; text: TranslationKeys }
> = {
  added: {
    icon: CircleCheck,
    tone: 'text-status-success',
    text: 'com_tenant_settings_repos_pick_mark_added',
  },
  shared: {
    icon: Users,
    tone: 'text-status-info',
    text: 'com_tenant_settings_repos_pick_mark_shared',
  },
};

/** How the picker words what the service refused, by its code; the service's own sentence is English and is not drawn. */
const REFUSED: Record<string, TranslationKeys> = {
  shared: 'com_tenant_settings_repos_pick_err_shared',
  already: 'com_tenant_settings_repos_pick_err_already',
  conflict: 'com_tenant_settings_repos_pick_err_conflict',
};

/**
 * Picking repositories to add from what GitHub says the person can push to (LOR-941): the repositories the GitHub app is installed on and the person's own GitHub reaches,
 * a search over them, a checkbox for each that is still to add, and under the list the address of a public repository (added read-only through the same request). Everything
 * ticked goes in ONE request and the service makes the person their owner. It opens from the Repositories tab of Connections; `onAdded` hears the change's job.
 */
export function RepoPicker({
  open,
  onClose,
  onAdded,
}: {
  open: boolean;
  onClose: () => void;
  onAdded: (job?: JobRef) => void;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const reachable = useReachableRepos(open);
  const again = useCheckReachableAgain();
  const add = useAddOwnRepos();
  const repos = useRepos(open);
  const searchId = useId();
  const addressId = useId();
  const [query, setQuery] = useState('');
  const [ticked, setTicked] = useState<string[]>([]);
  const [address, setAddress] = useState('');

  const hosts = useMemo(() => {
    const answer = repos.data;
    if (!answer || !answer.enabled) return ['github.com'];
    return answer.extraHost ? [answer.host, answer.extraHost] : [answer.host];
  }, [repos.data]);
  const typed = checkAddress(address, hosts);

  const listed: ReachableRepo[] = reachable.data?.repositories ?? [];
  const needle = query.trim().toLowerCase();
  const shown =
    needle === '' ? listed : listed.filter((r) => r.fullName.toLowerCase().includes(needle));
  /** Only what is still to add can be ticked, and only what the list still has (a Check again may have taken one away). */
  const choosable = new Set(listed.filter((r) => r.mark === 'available').map((r) => r.url));
  const urls = [...ticked.filter((url) => choosable.has(url))];
  const typedUrl = typed.ok ? address.trim() : null;
  if (typedUrl && !urls.some((url) => url.toLowerCase() === typedUrl.toLowerCase())) {
    urls.push(typedUrl);
  }
  const count = urls.length;

  const toggle = (url: string) =>
    setTicked((now) => (now.includes(url) ? now.filter((u) => u !== url) : [...now, url]));

  const close = () => {
    setQuery('');
    setTicked([]);
    setAddress('');
    add.reset();
    onClose();
  };

  const submit = () =>
    add.mutate(
      { urls },
      {
        onSuccess: (result) => {
          close();
          onAdded(result.job);
        },
      },
    );

  const status = errorStatus(reachable.error);
  const code = errorCode(reachable.error);
  const addCode = errorCode(add.error);
  const busy = reachable.isLoading || again.isLoading;

  const listBody = () => {
    if (reachable.isLoading) {
      return <Loading label={localize('com_tenant_settings_loading')} className="min-h-40 p-6" />;
    }
    if (reachable.error) {
      if (status === 409 && code === 'not_connected') {
        return (
          <Callout tone="info">{localize('com_tenant_settings_repos_pick_not_connected')}</Callout>
        );
      }
      if (status === 409 && code === 'expired') {
        return <Callout tone="info">{localize('com_tenant_settings_repos_pick_expired')}</Callout>;
      }
      if (status === 409 && code === 'no_app') {
        return <Callout tone="info">{localize('com_tenant_settings_repos_pick_no_app')}</Callout>;
      }
      return (
        <Callout tone="error" role="alert">
          {problemText(reachable.error) || localize('com_tenant_settings_error')}
        </Callout>
      );
    }
    if (listed.length === 0) {
      return (
        <div className="flex flex-col gap-1 text-sm">
          <p>{localize('com_tenant_settings_repos_pick_none')}</p>
          <p className="text-text-secondary text-xs">
            {localize('com_tenant_settings_repos_pick_none_help')}
          </p>
        </div>
      );
    }
    if (shown.length === 0) {
      return (
        <p className="text-text-secondary text-sm">
          {localize('com_tenant_settings_repos_pick_no_match', { query: query.trim() })}
        </p>
      );
    }
    return (
      <ul
        aria-label={localize('com_tenant_settings_repos_pick_list')}
        className="divide-border-light border-border-light max-h-72 divide-y overflow-y-auto rounded-lg border px-3"
      >
        {shown.map((repo) => {
          const mark = repo.mark === 'available' ? null : MARK[repo.mark];
          const Visibility = repo.private ? Lock : Globe;
          const on = repo.mark === 'available' && ticked.includes(repo.url);
          return (
            <li key={repo.url}>
              <label
                className={cn(
                  'flex min-h-11 items-center gap-2.5 py-2 text-sm',
                  mark ? 'cursor-default' : 'cursor-pointer',
                )}
              >
                <input
                  type="checkbox"
                  className="h-5 w-5 shrink-0"
                  checked={mark !== null || on}
                  disabled={mark !== null || add.isLoading}
                  onChange={() => toggle(repo.url)}
                  aria-label={repo.fullName}
                />
                <span className="min-w-0 flex-1 break-words">{repo.fullName}</span>
                <span className="text-text-secondary flex shrink-0 items-center gap-1 text-xs">
                  <Visibility aria-hidden="true" className="h-3.5 w-3.5" />
                  {localize(
                    repo.private
                      ? 'com_tenant_settings_repos_pick_private'
                      : 'com_tenant_settings_repos_pick_public',
                  )}
                </span>
                {mark ? (
                  <span className={cn('flex shrink-0 items-center gap-1 text-xs', mark.tone)}>
                    <mark.icon aria-hidden="true" className="h-3.5 w-3.5" />
                    {localize(mark.text)}
                  </span>
                ) : null}
              </label>
            </li>
          );
        })}
      </ul>
    );
  };

  const worded = addCode ? REFUSED[addCode] : undefined;
  const refusal = add.error
    ? (worded && localize(worded)) ||
      problemText(add.error) ||
      localize('com_tenant_settings_error')
    : null;

  return (
    <StepDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title={localize('com_tenant_settings_repos_pick_title')}
      stepTitle={localize('com_tenant_settings_repos_pick_sentence')}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={close}>
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            loading={again.isLoading}
            disabled={busy || add.isLoading}
            onClick={() => again.mutate()}
          >
            <RefreshCw aria-hidden="true" className="mr-1.5 h-4 w-4" />
            {localize('com_tenant_settings_repos_pick_check_again')}
          </Button>
          <Button
            type="button"
            className={SAVE}
            loading={add.isLoading}
            disabled={count === 0}
            onClick={submit}
          >
            {localize('com_tenant_settings_repos_pick_add', { count })}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-1.5">
        <label htmlFor={searchId} className="sr-only">
          {localize('com_tenant_settings_repos_pick_search')}
        </label>
        <Input
          id={searchId}
          className={CONTROL}
          type="search"
          autoComplete="off"
          spellCheck={false}
          placeholder={localize('com_tenant_settings_repos_pick_search')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {reachable.data ? (
          <p className="text-text-secondary text-xs">
            {localize('com_tenant_settings_repos_pick_checked', {
              when: formatWhen(reachable.data.checkedAt, i18n.language),
            })}
          </p>
        ) : null}
      </div>
      {listBody()}
      {again.error ? (
        <Callout tone="error" role="alert">
          {problemText(again.error) || localize('com_tenant_settings_error')}
        </Callout>
      ) : null}
      <FormRow
        label={localize('com_tenant_settings_repos_pick_address_label')}
        htmlFor={addressId}
        help={localize('com_tenant_settings_repos_pick_address_help', { host: hosts[0] })}
        problem={
          address.trim() !== '' && !typed.ok
            ? localize(
                typed.rules.find((rule) => rule.why)?.why ??
                  'com_tenant_settings_repos_why_not_url',
                { host: hosts.join(' / ') },
              )
            : null
        }
      >
        <Input
          id={addressId}
          className={CONTROL}
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          value={address}
          aria-describedby={`${addressId}-help`}
          onChange={(e) => setAddress(e.target.value)}
        />
      </FormRow>
      {refusal ? (
        <Callout tone="error" role="alert">
          {refusal}
        </Callout>
      ) : null}
    </StepDialog>
  );
}
