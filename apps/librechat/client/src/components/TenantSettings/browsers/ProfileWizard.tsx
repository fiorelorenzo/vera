import { useEffect, useId, useState } from 'react';
import { CircleAlert, CircleCheck, CircleHelp, Plus, X } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { useSearchParams } from 'react-router-dom';
import ScreenView from '~/components/Chat/BrowserPanel/ScreenView';
import { Logo } from '~/components/Logo';
import { useAuthContext, useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { PersonCell } from '../PersonMark';
import { usePeopleProfiles } from '../usePeople';
import { Wizard } from '../Wizard';
import type { WizardStep } from '../Wizard';
import { CONTROL, Callout, ENTER, FormRow } from '../ui';
import { problemText } from '../useTenantSettings';
import {
  useBrowsers,
  useConfirmAccount,
  useCreateBrowser,
  useRefreshAccounts,
  useRemoveBrowser,
} from '../useBrowsers';
import type { BrowserProfile } from '../useBrowsers';
import { ImportCookiesDialog } from './ImportCookiesDialog';
import { errorCode, nameProblem, slugify } from './cookieFile';
import {
  MAX_SITES,
  STEPS,
  USUAL_SITES,
  accountOf,
  canAdvance,
  cancelPlan,
  checkSite,
  leaveWizard,
  nextSite,
  profileSlug,
  readWizard,
  signInAddress,
  siteHost,
  siteLabel,
  stepIndex,
  summary,
  withDone,
  withSite,
  withoutSite,
  writeWizard,
} from './wizardModel';
import type { SiteCheck, WizardState } from './wizardModel';

const CHIP =
  'inline-flex min-h-11 items-center gap-2 rounded-full border px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-primary motion-safe:transition-colors motion-safe:duration-150';

const CHECK_LOOK = {
  verified: { tone: 'text-status-success', Icon: CircleCheck },
  looks: { tone: 'text-status-warning', Icon: CircleHelp },
  confirmed: { tone: 'text-text-secondary', Icon: CircleHelp },
  none: { tone: 'text-status-error', Icon: CircleAlert },
} as const;

/** A site's logo: the profile's own once the browser shows the site, else the letter mark. */
function SiteLogo({
  profile,
  host,
  size = 'sm',
}: {
  profile: string | null;
  host: string;
  size?: 'sm' | 'md';
}) {
  return (
    <Logo
      // The usual sites have the product's own logo for any profile name, so the chips show it before the browser exists.
      logo={
        profile || USUAL_SITES.some((site) => site.host === host)
          ? { kind: 'profile-site', profile: profile ?? 'new', host }
          : null
      }
      name={siteLabel(host)}
      hue={host}
      size={size}
    />
  );
}

/**
 * Adding a browser that is signed in (LOR-774): four steps in an in-area page, the state in the address so a reload resumes. The profile is
 * made when the person leaves the first step; each site is signed in on the browser's own screen (`ScreenView`, the one the browser panel
 * uses) or with a cookie file; then the browser is read and each site is reported as verified, looks signed in, or not signed in, and a
 * site whose account could not be read is confirmed by the person. Cancelling after the profile exists offers to remove it.
 */
export function ProfileWizard({ owners }: { owners?: string[] } = {}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const people = usePeopleProfiles(owners !== undefined);
  const [params, setParams] = useSearchParams();
  const state = readWizard(params);
  const browsers = useBrowsers(true);
  const create = useCreateBrowser();
  const remove = useRemoveBrowser();
  const refresh = useRefreshAccounts();
  const ids = { name: useId(), purpose: useId(), site: useId() };

  const [another, setAnother] = useState('');
  const [failure, setFailure] = useState<unknown>(null);
  const [leaving, setLeaving] = useState(false);
  /** The site whose sign-in screen is open right now. */
  const [screen, setScreen] = useState<string | null>(null);
  const [importing, setImporting] = useState<string | null>(null);

  const go = (update: (current: WizardState) => WizardState, replace = false) =>
    setParams((current) => writeWizard(current, update(readWizard(current))), { replace });
  const leave = () => {
    setParams((current) => leaveWizard(current), { replace: false });
  };

  const profiles = browsers.data?.profiles ?? [];
  const profile: BrowserProfile | undefined = state.profile
    ? profiles.find((p) => p.name === state.profile)
    : undefined;
  const typedName = state.name;
  const slug = state.profile ?? slugify(typedName);
  const problem = state.profile ? null : nameProblem(typedName);
  const taken =
    state.profile === null && slug !== '' && profiles.some((p) => p.name === slug)
      ? localize('com_tenant_settings_browsers_taken')
      : null;
  const nameText = problem ? localize(`com_tenant_settings_browsers_name_${problem}`) : taken;

  // The browser is read on entering the check step, and the list keeps its answer fresh while a person is signing in.
  const checking = state.step === 'check' && state.profile !== null;
  const refreshNow = refresh.mutate;
  useEffect(() => {
    if (checking && state.profile) {
      refreshNow({ name: state.profile });
    }
  }, [checking, state.profile, refreshNow]);

  const steps: WizardStep[] = [
    { id: 'sites', label: localize('com_tenant_settings_pw_step_sites') },
    { id: 'sign-in', label: localize('com_tenant_settings_pw_step_signin') },
    { id: 'check', label: localize('com_tenant_settings_pw_step_check') },
    { id: 'done', label: localize('com_tenant_settings_pw_step_done') },
  ];

  // An administrator chooses whose the browser is (the person making it by default); anyone else makes their own and is not asked.
  const me = user?.email?.toLowerCase() ?? '';
  const chosenOwner =
    owners === undefined ? '' : state.owner || (owners.includes(me) ? me : (owners[0] ?? ''));

  const createProfile = (then: (made: string) => void) => {
    setFailure(null);
    const purpose = state.purpose.trim();
    create.mutate(
      {
        name: slug,
        ...(purpose ? { purpose } : {}),
        ...(chosenOwner && chosenOwner !== me ? { owner: chosenOwner } : {}),
      },
      {
        onSuccess: (made) => then(made.name),
        onError: (error) => setFailure(error),
      },
    );
  };

  const onNext = () => {
    if (state.step === 'sites') {
      if (state.profile) {
        go((s) => ({ ...s, step: 'sign-in' }));
        return;
      }
      createProfile((made) => go((s) => ({ ...s, profile: made, fresh: true, step: 'sign-in' })));
      return;
    }
    go((s) => ({ ...s, step: STEPS[stepIndex(s.step) + 1] }));
  };
  const onBack = () => go((s) => ({ ...s, step: STEPS[Math.max(0, stepIndex(s.step) - 1)] }));
  const justCreate = () =>
    createProfile((made) =>
      go((s) => ({ ...s, profile: made, fresh: true, sites: [], done: [], step: 'done' })),
    );

  const plan = cancelPlan(state);
  const onCancel = () => {
    if (plan.offerRemoval) {
      setScreen(null);
      setLeaving(true);
      return;
    }
    leave();
  };
  const removeIt = () => {
    if (plan.profile === null) return;
    remove.mutate(plan.profile, { onSuccess: leave });
  };

  const failureText = (): string | null => {
    if (failure === null) return null;
    if (errorCode(failure) === 'taken') return localize('com_tenant_settings_browsers_taken');
    return problemText(failure) || localize('com_tenant_settings_error');
  };
  const failed = failureText();

  // ---- step 1: name and sites -----------------------------------------------------------------------------------------

  const addAnother = () => {
    const host = siteHost(another);
    if (host === null) return;
    go((s) => withSite(s, host), true);
    setAnother('');
  };
  const anotherHost = siteHost(another);
  const anotherBad = another.trim() !== '' && anotherHost === null;
  const chosenCustom = state.sites.filter((host) => !USUAL_SITES.some((s) => s.host === host));

  const sitesStep = (
    <>
      <h2 className="text-base font-semibold">{localize('com_tenant_settings_pw_sites_title')}</h2>
      {failed ? <Callout tone="error">{failed}</Callout> : null}
      {state.profile ? (
        <p className="text-sm">
          {localize('com_tenant_settings_pw_existing', { name: state.profile })}
        </p>
      ) : (
        <>
          <FormRow
            label={localize('com_tenant_settings_browsers_name_label')}
            help={localize('com_tenant_settings_browsers_name_help')}
            problem={nameText}
            htmlFor={ids.name}
          >
            <Input
              id={ids.name}
              className={CONTROL}
              value={typedName}
              maxLength={60}
              autoComplete="off"
              aria-invalid={nameText ? true : undefined}
              aria-describedby={
                nameText ? `${ids.name}-help ${ids.name}-problem` : `${ids.name}-help`
              }
              onChange={(e) => go((s) => ({ ...s, name: e.target.value }), true)}
            />
            {slug && !nameText ? (
              <p className="text-text-secondary text-xs">
                {localize('com_tenant_settings_browsers_slug_hint', { name: slug })}
              </p>
            ) : null}
          </FormRow>
          {owners !== undefined && owners.length > 0 ? (
            <fieldset className="flex flex-col gap-1.5">
              <legend className="text-sm font-medium">
                {localize('com_tenant_settings_browsers_owner')}
              </legend>
              <p id={`${ids.name}-owner-help`} className="text-text-secondary text-xs">
                {localize('com_tenant_settings_browsers_owner_help')}
              </p>
              <ul>
                {owners.map((email) => (
                  <li key={email}>
                    <label className="flex min-h-11 cursor-pointer items-center gap-2.5 py-1.5">
                      <input
                        type="radio"
                        name={`${ids.name}-owner`}
                        className="h-5 w-5 shrink-0"
                        aria-describedby={`${ids.name}-owner-help`}
                        checked={chosenOwner === email}
                        onChange={() => go((s) => ({ ...s, owner: email }), true)}
                      />
                      <PersonCell
                        email={email}
                        profiles={people}
                        suffix={
                          email === me ? localize('com_tenant_settings_browsers_you') : undefined
                        }
                      />
                    </label>
                  </li>
                ))}
              </ul>
            </fieldset>
          ) : null}
          <FormRow
            label={localize('com_tenant_settings_browsers_purpose_label')}
            help={localize('com_tenant_settings_browsers_purpose_help')}
            htmlFor={ids.purpose}
          >
            <Input
              id={ids.purpose}
              className={CONTROL}
              value={state.purpose}
              maxLength={200}
              autoComplete="off"
              onChange={(e) => go((s) => ({ ...s, purpose: e.target.value }), true)}
            />
          </FormRow>
        </>
      )}
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-medium">
          {localize('com_tenant_settings_pw_sites_label')}
        </legend>
        <div className="flex flex-wrap gap-2">
          {USUAL_SITES.map((site) => {
            const on = state.sites.includes(site.host);
            return (
              <button
                key={site.host}
                type="button"
                aria-pressed={on}
                onClick={() =>
                  go((s) => (on ? withoutSite(s, site.host) : withSite(s, site.host)), true)
                }
                className={cn(
                  CHIP,
                  on
                    ? 'border-text-primary bg-surface-tertiary'
                    : 'border-border-medium hover:bg-surface-hover',
                )}
              >
                <SiteLogo profile={null} host={site.host} />
                {site.label}
              </button>
            );
          })}
          {chosenCustom.map((host) => (
            <button
              key={host}
              type="button"
              aria-label={localize('com_tenant_settings_pw_site_remove', { site: host })}
              onClick={() => go((s) => withoutSite(s, host), true)}
              className={cn(CHIP, 'border-text-primary bg-surface-tertiary')}
            >
              <SiteLogo profile={null} host={host} />
              {host}
              <X aria-hidden="true" className="text-text-secondary h-4 w-4" />
            </button>
          ))}
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={ids.site} className="text-text-secondary text-sm">
            {localize('com_tenant_settings_pw_another')}
          </label>
          <div className="flex gap-2">
            <Input
              id={ids.site}
              className={cn(CONTROL, 'min-w-0 flex-1')}
              value={another}
              inputMode="url"
              autoComplete="off"
              placeholder="example.com"
              aria-invalid={anotherBad ? true : undefined}
              onChange={(e) => setAnother(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addAnother();
                }
              }}
            />
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={anotherHost === null || state.sites.length >= MAX_SITES}
              onClick={addAnother}
            >
              <Plus aria-hidden="true" className="mr-1 h-4 w-4" />
              {localize('com_tenant_settings_pw_add_site')}
            </Button>
          </div>
          {anotherBad ? (
            <p role="alert" className="text-status-error text-xs">
              {localize('com_tenant_settings_pw_site_bad')}
            </p>
          ) : null}
        </div>
      </fieldset>
      {state.profile === null ? (
        <Button
          type="button"
          variant="ghost"
          className="text-text-secondary min-h-11 self-start"
          loading={create.isLoading}
          disabled={profileSlug(typedName) === null || taken !== null}
          onClick={justCreate}
        >
          {localize('com_tenant_settings_pw_just_create')}
        </Button>
      ) : null}
    </>
  );

  // ---- step 2: sign in ------------------------------------------------------------------------------------------------

  const current = nextSite(state);
  const rowLabel = (open: boolean, finished: boolean, next: boolean): string => {
    if (open) return localize('com_tenant_settings_pw_signing');
    if (finished) return localize('com_tenant_settings_pw_finished');
    return next
      ? localize('com_tenant_settings_pw_next_up')
      : localize('com_tenant_settings_pw_waiting');
  };
  const busyElsewhere = profile?.state === 'signing-in' && screen === null;
  const signInStep = (
    <>
      <h2 className="text-base font-semibold">{localize('com_tenant_settings_pw_signin_title')}</h2>
      <p className="text-text-secondary text-sm">
        {localize('com_tenant_settings_pw_signin_text')}
      </p>
      {busyElsewhere ? (
        <Callout tone="warn">{localize('com_tenant_settings_browsers_signin_busy')}</Callout>
      ) : null}
      <ul className="divide-border-light border-border-light divide-y rounded-lg border px-4">
        {state.sites.map((host) => {
          const finished = state.done.includes(host);
          const open = screen === host;
          const label = rowLabel(open, finished, host === current);
          return (
            <li key={host} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center">
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <SiteLogo profile={state.profile} host={host} size="md" />
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{siteLabel(host)}</p>
                  <p className="text-text-secondary text-xs" aria-live="polite">
                    {label}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant={finished ? 'outline' : 'default'}
                  className="min-h-11"
                  disabled={(screen !== null && !open) || busyElsewhere || open}
                  onClick={() => setScreen(host)}
                >
                  {finished
                    ? localize('com_tenant_settings_pw_signin_again')
                    : localize('com_tenant_settings_browsers_sign_in')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="text-text-secondary min-h-11"
                  disabled={screen !== null}
                  onClick={() => setImporting(host)}
                >
                  {localize('com_tenant_settings_pw_cookie_file')}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
      {screen !== null && state.profile ? (
        <div
          className="border-border-light bg-surface-primary flex h-[28rem] min-h-0 flex-col overflow-hidden rounded-lg border md:h-[34rem]"
          data-testid="wizard-screen"
        >
          <ScreenView
            key={screen}
            profile={state.profile}
            label={siteLabel(screen)}
            page={signInAddress(screen)}
            startsBrowser
            onRelease={() => {
              const finishedHost = screen;
              setScreen(null);
              go((s) => withDone(s, finishedHost));
              if (state.profile) refreshNow({ name: state.profile });
            }}
          />
        </div>
      ) : null}
      {screen !== null ? (
        <p className="text-text-secondary text-xs">
          {localize('com_tenant_settings_pw_screen_hint')}
        </p>
      ) : null}
    </>
  );

  // ---- step 3: check the accounts -------------------------------------------------------------------------------------

  const accounts = profile?.accounts ?? [];
  const confirm = useConfirmAccount();
  const [typed, setTyped] = useState<Record<string, string>>({});
  const checkText = (check: SiteCheck, account: string | null): string => {
    switch (check.kind) {
      case 'verified':
        return localize('com_tenant_settings_pw_verified', { account: account ?? check.label });
      case 'looks':
        return localize('com_tenant_settings_pw_looks');
      case 'confirmed':
        return account
          ? localize('com_tenant_settings_pw_confirmed_as', { account })
          : localize('com_tenant_settings_pw_confirmed');
      case 'none':
        return localize('com_tenant_settings_pw_none');
    }
  };
  const rowFor = (host: string, check: SiteCheck) => {
    const { tone, Icon } = CHECK_LOOK[check.kind];
    const account = check.kind === 'none' ? null : accountOf(check.label);
    const text = checkText(check, account);
    const inputId = `${ids.site}-${host}`;
    return (
      <li key={host} className="flex flex-col gap-2 py-3">
        <div className="flex items-center gap-3">
          <SiteLogo profile={state.profile} host={host} size="md" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{siteLabel(host)}</p>
            <p className={cn('flex items-center gap-1.5 text-sm', tone)}>
              <Icon aria-hidden="true" className="h-4 w-4 shrink-0" />
              <span className="text-text-primary min-w-0 break-words">{text}</span>
            </p>
          </div>
        </div>
        {check.kind === 'looks' ? (
          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <label htmlFor={inputId} className="text-text-secondary text-xs">
                {localize('com_tenant_settings_pw_account_label')}
              </label>
              <Input
                id={inputId}
                className={CONTROL}
                value={typed[host] ?? ''}
                maxLength={80}
                autoComplete="off"
                onChange={(e) => setTyped((t) => ({ ...t, [host]: e.target.value }))}
              />
            </div>
            <Button
              type="button"
              className="min-h-11"
              loading={confirm.isLoading}
              disabled={!state.profile}
              onClick={() =>
                state.profile &&
                confirm.mutate({ name: state.profile, host, account: (typed[host] ?? '').trim() })
              }
            >
              {localize('com_tenant_settings_pw_that_is_me')}
            </Button>
          </div>
        ) : null}
        {check.kind === 'none' ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11 self-start"
            onClick={() =>
              go((s) => ({ ...s, step: 'sign-in', done: s.done.filter((h) => h !== host) }))
            }
          >
            {localize('com_tenant_settings_pw_signin_again')}
          </Button>
        ) : null}
      </li>
    );
  };
  const checkStep = (
    <>
      <h2 className="text-base font-semibold">{localize('com_tenant_settings_pw_check_title')}</h2>
      <p className="text-text-secondary text-sm">{localize('com_tenant_settings_pw_check_text')}</p>
      {refresh.isLoading || (browsers.isLoading && !profile) ? (
        <p role="status" className="text-text-secondary text-sm">
          {localize('com_tenant_settings_pw_reading')}
        </p>
      ) : null}
      {refresh.data && !refresh.data.checked ? (
        <Callout tone="info">{localize('com_tenant_settings_pw_not_running')}</Callout>
      ) : null}
      {confirm.error ? (
        <Callout tone="error">
          {problemText(confirm.error) || localize('com_tenant_settings_error')}
        </Callout>
      ) : null}
      <ul
        className={cn(
          'divide-border-light border-border-light divide-y rounded-lg border px-4',
          ENTER,
        )}
      >
        {state.sites.map((host) => rowFor(host, checkSite(host, accounts)))}
      </ul>
      <Button
        type="button"
        variant="outline"
        className="min-h-11 self-start"
        disabled={!state.profile || refresh.isLoading}
        onClick={() => state.profile && refreshNow({ name: state.profile })}
      >
        {localize('com_tenant_settings_pw_check_again')}
      </Button>
    </>
  );

  // ---- step 4: done ---------------------------------------------------------------------------------------------------

  const result = summary(state, accounts);
  const doneStep = (
    <>
      <Callout tone="ok" role="status">
        {result.signedIn.length > 0
          ? localize('com_tenant_settings_pw_done_in', {
              name: state.profile ?? slug,
              sites: result.signedIn.map(siteLabel).join(', '),
            })
          : localize('com_tenant_settings_pw_done_empty', { name: state.profile ?? slug })}
      </Callout>
      {result.missing.length > 0 && state.sites.length > 0 ? (
        <Callout tone="warn">
          {localize('com_tenant_settings_pw_done_missing', {
            sites: result.missing.map(siteLabel).join(', '),
          })}
        </Callout>
      ) : null}
      {profile && profile.accounts.length > 0 ? (
        <ul
          aria-label={localize('com_tenant_settings_browsers_accounts')}
          className="flex list-none flex-wrap gap-2 p-0"
        >
          {profile.accounts.map((account) => (
            <li
              key={account.label}
              className="border-border-light bg-surface-secondary inline-flex items-center gap-2 rounded-full border px-3 py-1 text-sm"
            >
              <Logo
                logo={
                  account.host && state.profile
                    ? { kind: 'profile-site', profile: state.profile, host: account.host }
                    : null
                }
                name={account.label}
                hue={account.host ?? account.label}
                size="sm"
              />
              {account.label}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="text-text-secondary text-sm">{localize('com_tenant_settings_pw_done_again')}</p>
    </>
  );

  const body = {
    sites: sitesStep,
    'sign-in': signInStep,
    check: checkStep,
    done: doneStep,
  }[state.step];

  return (
    <>
      {leaving && plan.profile ? (
        <Callout tone="warn" className="mb-4">
          <p className="text-sm">
            {localize('com_tenant_settings_pw_leave', { name: plan.profile })}
          </p>
          {remove.error ? (
            <p role="alert" className="text-status-error mt-1 text-sm">
              {problemText(remove.error) || localize('com_tenant_settings_error')}
            </p>
          ) : null}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button type="button" variant="outline" className="min-h-11" onClick={leave}>
              {localize('com_tenant_settings_pw_keep')}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="border-status-error text-status-error min-h-11"
              loading={remove.isLoading}
              onClick={removeIt}
            >
              {localize('com_tenant_settings_pw_remove')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              onClick={() => setLeaving(false)}
            >
              {localize('com_tenant_settings_pw_stay')}
            </Button>
          </div>
        </Callout>
      ) : null}
      <Wizard
        label={localize('com_tenant_settings_pw_label')}
        steps={steps}
        index={stepIndex(state.step)}
        canNext={canAdvance(state) && nameText === null && screen === null && !create.isLoading}
        busy={create.isLoading}
        doLabel={localize('com_tenant_settings_pw_finish')}
        onBack={onBack}
        onNext={onNext}
        onDo={leave}
        onCancel={onCancel}
      >
        {body}
      </Wizard>
      {importing !== null && state.profile ? (
        <ImportCookiesDialog
          name={state.profile}
          inWizard
          onClose={() => setImporting(null)}
          onCheck={() => {
            const host = importing;
            setImporting(null);
            go((s) => withDone(s, host));
            if (state.profile) refreshNow({ name: state.profile });
          }}
        />
      ) : null}
    </>
  );
}
