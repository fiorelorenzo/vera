import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Plus, X } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { useTranslation } from 'react-i18next';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn, formatTime } from '~/utils';
import { EMPTY_STAGED, currentValue, pathKey, signInClient, stageSignIn } from '../ops';
import { Segmented } from '../Choices';
import {
  AreaIntro,
  AreaLoading,
  Block,
  CONTROL,
  Callout,
  CopyLink,
  ENTER,
  SettingRow,
  TechnicalDetails,
  card,
} from '../ui';
import { problemText } from '../useTenantSettings';
import { useSignInTest, useSignInView, useStartSignInTest } from '../useSignIn';
import type { SignInResult } from '../useSignIn';
import type { Path } from '../types';
import type { AreaProps } from './types';

const DOMAINS: Path = ['auth', 'allowedDomains'];
const POLICY: Path = ['auth', 'joinPolicy'];
/** The schema's own rule for an email domain (`src/tenant/tenant.mjs`). */
const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

const METHOD: Record<string, TranslationKeys> = {
  google: 'com_tenant_settings_login_method_google',
  entra: 'com_tenant_settings_login_method_entra',
  generic: 'com_tenant_settings_login_method_generic',
};
const FAILED: Record<string, TranslationKeys> = {
  secret: 'com_tenant_settings_login_failed_secret',
  provider: 'com_tenant_settings_login_failed_provider',
  no_email: 'com_tenant_settings_login_failed_no_email',
  unverified: 'com_tenant_settings_login_failed_unverified',
  claim: 'com_tenant_settings_login_failed_claim',
  discovery: 'com_tenant_settings_login_failed_discovery',
  issuer: 'com_tenant_settings_login_failed_issuer',
  token: 'com_tenant_settings_login_failed_token',
};
const REVERTED: Record<string, TranslationKeys> = {
  issuer: 'com_tenant_settings_login_reverted_issuer',
  secret: 'com_tenant_settings_login_reverted_secret',
  credentials: 'com_tenant_settings_login_reverted_credentials',
  apply: 'com_tenant_settings_login_reverted_apply',
};

/** Where a value on the page comes from, said under it. */
function Source({ children }: { children: ReactNode }) {
  return <p className="text-text-secondary mt-1 text-xs">{children}</p>;
}

/** The allowed domains as chips: each but the owner's can be taken off, and a new one is typed in place of the add button. */
function Domains({
  value,
  owner,
  onChange,
}: {
  value: string[];
  owner: string;
  onChange: (next: string[]) => void;
}) {
  const localize = useLocalize();
  const [typed, setTyped] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const adding = typed !== null;
  // The field takes the focus the add button had.
  useEffect(() => {
    if (adding) field.current?.focus();
  }, [adding]);
  const chip =
    'bg-surface-tertiary inline-flex min-h-11 items-center gap-1.5 rounded-full px-3.5 text-sm break-all';
  const add = () => {
    const domain = (typed ?? '').trim().toLowerCase();
    if (domain !== '' && !DOMAIN.test(domain)) return setBad(true);
    if (domain !== '' && !value.includes(domain)) onChange([...value, domain]);
    setTyped(null);
    setBad(false);
  };
  return (
    <>
      <ul className="flex flex-wrap gap-2">
        {value.map((domain) => (
          <li key={domain}>
            {domain === owner ? (
              <span className={chip}>{domain}</span>
            ) : (
              <button
                type="button"
                className={cn(chip, 'hover:bg-surface-hover')}
                aria-label={localize('com_tenant_settings_login_domain_remove', { domain })}
                onClick={() => onChange(value.filter((other) => other !== domain))}
              >
                {domain}
                <X aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
              </button>
            )}
          </li>
        ))}
        {typed === null ? (
          <li>
            <button
              type="button"
              className="border-border-medium hover:bg-surface-hover inline-flex min-h-11 items-center gap-1.5 rounded-full border border-dashed px-3.5 text-sm"
              onClick={() => setTyped('')}
            >
              <Plus aria-hidden="true" className="h-3.5 w-3.5" />
              {localize('com_tenant_settings_login_add')}
            </button>
          </li>
        ) : null}
      </ul>
      {typed !== null ? (
        <form
          className="mt-2 flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            add();
          }}
        >
          <div className="min-w-0 flex-1">
            <Input
              ref={field}
              autoComplete="off"
              spellCheck={false}
              aria-label={localize('com_tenant_settings_login_domain_input')}
              className={CONTROL}
              value={typed}
              onChange={(event) => {
                setTyped(event.target.value);
                setBad(false);
              }}
            />
          </div>
          <Button type="submit" variant="outline" className="min-h-11">
            {localize('com_tenant_settings_login_add')}
          </Button>
        </form>
      ) : null}
      {bad ? (
        <p role="alert" className="text-status-error mt-1.5 text-xs">
          {localize('com_tenant_settings_login_domain_bad')}
        </p>
      ) : null}
    </>
  );
}

/** What a passed test showed: the claims, and what they mean here. */
function Claims({ result }: { result: Extract<SignInResult, { ok: true }> }) {
  const localize = useLocalize();
  const role = (listed: NonNullable<typeof result.listed>) => {
    if (listed.kind === 'custom') return listed.role;
    return localize(
      listed.kind === 'admin'
        ? 'com_tenant_settings_login_role_admin'
        : 'com_tenant_settings_login_role_member',
    );
  };
  const rows: Array<[TranslationKeys, string]> = [
    ['com_tenant_settings_login_claim_email', result.email],
    [
      'com_tenant_settings_login_claim_name',
      result.name ?? localize('com_tenant_settings_login_not_said'),
    ],
    [
      'com_tenant_settings_login_claim_verified',
      result.emailVerified
        ? localize('com_tenant_settings_login_yes')
        : localize('com_tenant_settings_login_not_said'),
    ],
    [
      'com_tenant_settings_login_claim_domain',
      localize(
        result.domain.allowed
          ? 'com_tenant_settings_login_domain_allowed'
          : 'com_tenant_settings_login_domain_refused',
        { domain: result.domain.name },
      ),
    ],
    [
      'com_tenant_settings_login_claim_listed',
      result.listed
        ? localize('com_tenant_settings_login_listed_role', { role: role(result.listed) })
        : localize('com_tenant_settings_login_no'),
    ],
  ];
  if (result.group !== undefined) {
    rows.push([
      'com_tenant_settings_login_claim_group',
      localize(result.group ? 'com_tenant_settings_login_yes' : 'com_tenant_settings_login_no'),
    ]);
  }
  return (
    <dl className="mt-2 flex flex-col gap-1 text-sm">
      {rows.map(([label, value]) => (
        <div key={label} className="flex justify-between gap-3">
          <dt className="text-text-secondary">{localize(label)}</dt>
          <dd className="min-w-0 text-right break-words">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The last change of how people sign in, when its check after applying put the earlier settings back. */
function PutBack({ guard }: { guard: { reverted: boolean; code?: string; reason?: string } }) {
  const localize = useLocalize();
  return (
    <Callout tone="error" role="alert" className="mb-6">
      <p className="font-semibold">{localize('com_tenant_settings_login_reverted_title')}</p>
      <p className="mt-1">
        {localize('com_tenant_settings_login_reverted_text', {
          reason: localize(
            REVERTED[guard.code ?? ''] ?? 'com_tenant_settings_login_reverted_check',
          ),
        })}
      </p>
      <TechnicalDetails text={guard.reason} />
    </Callout>
  );
}

export default function SignIn(p: AreaProps) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const view = useSignInView();
  const start = useStartSignInTest();
  const [test, setTest] = useState<{ id: string; url?: string; client: string } | null>(null);
  const [replacing, setReplacing] = useState(false);
  const answered = useSignInTest(test?.id ?? null);
  const result = answered.data?.status === 'done' ? answered.data.result : null;
  const passedClient = result?.ok === true ? test?.client : undefined;
  const { onFile } = p;
  // The bar saves a new client only when a test passed with exactly it.
  useEffect(() => {
    if (passedClient === undefined) return;
    // The same object back is no new state: the shell hands a new `onFile` on every render.
    onFile((staged) =>
      staged.signIn === undefined || staged.signIn.passed === passedClient
        ? staged
        : { ...staged, signIn: { ...staged.signIn, passed: passedClient } },
    );
  }, [passedClient, onFile]);
  // Saved or discarded: the secret's field closes again.
  useEffect(() => {
    if (p.staged === EMPTY_STAGED) setReplacing(false);
  }, [p.staged]);

  const config = p.state.config;
  const auth = (config.auth ?? {}) as {
    kind?: string;
    provider?: string;
    allowedDomains?: string[];
    joinPolicy?: string;
  };
  const oidc = auth.kind === 'oidc';
  const provider = auth.provider ?? 'generic';
  const providerName =
    { google: 'Google', entra: 'Microsoft' }[provider] ??
    localize('com_tenant_settings_login_provider');
  const Provider = providerName.charAt(0).toUpperCase() + providerName.slice(1);
  const method = localize(
    oidc ? (METHOD[provider] ?? METHOD.generic) : 'com_tenant_settings_login_method_email',
  );
  const intro = (
    <AreaIntro
      title={localize('com_tenant_settings_area_login')}
      text={localize('com_tenant_settings_login_intro')}
    />
  );

  if (view.isError) {
    return (
      <div className={ENTER}>
        {intro}
        <Callout tone="error">{localize('com_tenant_settings_unavailable')}</Callout>
      </div>
    );
  }
  if (!view.data) return <AreaLoading />;
  const domains = (currentValue(config, p.staged, DOMAINS) as string[] | undefined) ?? [];

  if (!view.data.owner) {
    return (
      <div className={ENTER}>
        {intro}
        <div className={card}>
          <div className="py-3">
            <p className="text-sm font-medium">{localize('com_tenant_settings_login_read_only')}</p>
            <p className="text-text-secondary mt-0.5 text-xs">
              {oidc
                ? localize('com_tenant_settings_login_read_only_oidc', {
                    method,
                    domains: new Intl.ListFormat(i18n.language).format(domains),
                  })
                : localize('com_tenant_settings_login_read_only_email', { method })}
            </p>
          </div>
        </div>
      </div>
    );
  }

  const methodRow = (
    <SettingRow
      label={localize('com_tenant_settings_login_method')}
      help={localize('com_tenant_settings_login_method_help')}
    >
      <p className="text-sm">{method}</p>
      <Source>{localize('com_tenant_settings_login_source_install')}</Source>
    </SettingRow>
  );
  if (!oidc) {
    return (
      <div className={ENTER}>
        {intro}
        <div className={card}>{methodRow}</div>
      </div>
    );
  }

  const savedId = view.data.clientId ?? '';
  const typedId = p.staged.signIn?.clientId;
  const typedSecret = p.staged.signIn?.clientSecret;
  const typingSecret = replacing || !view.data.secretSet || typedSecret !== undefined;
  const savedPolicy = auth.joinPolicy ?? 'roster';
  const policy = (currentValue(config, p.staged, POLICY) as string | undefined) ?? 'roster';
  const edited = (path: Path) => p.staged.edits[pathKey(path)] !== undefined;
  let policySource: TranslationKeys = 'com_tenant_settings_login_saved';
  if (edited(POLICY)) policySource = 'com_tenant_settings_login_modified';
  else if (auth.joinPolicy === undefined) policySource = 'com_tenant_settings_login_default';
  // The schema requires an owner under company sign-in, and their domain among the allowed ones.
  const access: { owner?: string } = config.access ?? {};
  const ownerDomain = access.owner?.split('@')[1]?.toLowerCase() ?? '';
  const waiting = test !== null && result === null && !answered.isError;
  const newClient = typedId !== undefined || typedSecret !== undefined;
  const lastGuarded = p.state.jobs.find((job) => job.guard !== undefined)?.guard;

  const runTest = () => {
    // Opened in the click itself, or the browser blocks it; it is sent to the provider once the service has answered.
    const popup = window.open('', 'vera-signin-test', 'popup,width=520,height=680');
    const client = signInClient(p.staged.signIn);
    setTest(null);
    start.mutate(
      {
        allowedDomains: domains,
        ...(typedId !== undefined ? { clientId: typedId } : {}),
        ...(typedSecret !== undefined ? { clientSecret: typedSecret } : {}),
      },
      {
        onSuccess: ({ id, url }) => {
          setTest({ id, url, client });
          if (url && popup) popup.location.href = url;
          else popup?.close();
        },
        onError: () => popup?.close(),
      },
    );
  };

  return (
    <div className={ENTER}>
      {intro}
      {lastGuarded?.reverted ? <PutBack guard={lastGuarded} /> : null}

      <Block
        title={localize('com_tenant_settings_login_company')}
        help={localize('com_tenant_settings_login_company_help')}
      >
        <div className={card}>
          {methodRow}
          <SettingRow
            label={localize('com_tenant_settings_login_redirect')}
            help={
              provider === 'generic'
                ? localize('com_tenant_settings_login_redirect_help_generic')
                : localize('com_tenant_settings_login_redirect_help', { provider: providerName })
            }
          >
            <div className="flex flex-wrap items-center gap-2">
              <code className="border-border-medium min-w-0 flex-[1_1_12rem] rounded-lg border px-3 py-2 text-xs break-all">
                {view.data.redirectUri}
              </code>
              <CopyLink link={view.data.redirectUri ?? ''} label={localize('com_ui_copy')} />
            </div>
          </SettingRow>
          <SettingRow
            label={localize('com_tenant_settings_login_client_id')}
            htmlFor="login-client-id"
          >
            <Input
              id="login-client-id"
              autoComplete="off"
              spellCheck={false}
              className={CONTROL}
              value={typedId ?? savedId}
              onChange={(event) =>
                p.onFile((staged) =>
                  stageSignIn(staged, {
                    clientId: event.target.value === savedId ? undefined : event.target.value,
                  }),
                )
              }
            />
            <Source>
              {localize(
                typedId === undefined
                  ? 'com_tenant_settings_login_saved'
                  : 'com_tenant_settings_login_unsaved',
              )}
            </Source>
          </SettingRow>
          <SettingRow
            label={localize('com_tenant_settings_login_secret')}
            {...(typingSecret ? { htmlFor: 'login-client-secret' } : {})}
          >
            {typingSecret ? (
              <div className="flex gap-2">
                <div className="min-w-0 flex-1">
                  <Input
                    id="login-client-secret"
                    type="password"
                    autoComplete="new-password"
                    className={CONTROL}
                    value={typedSecret ?? ''}
                    onChange={(event) =>
                      p.onFile((staged) =>
                        stageSignIn(staged, { clientSecret: event.target.value }),
                      )
                    }
                  />
                </div>
                {view.data.secretSet ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    onClick={() => {
                      setReplacing(false);
                      p.onFile((staged) => stageSignIn(staged, { clientSecret: undefined }));
                    }}
                  >
                    {localize('com_ui_cancel')}
                  </Button>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-status-success text-sm font-medium">
                  {localize('com_tenant_settings_login_secret_saved')}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => setReplacing(true)}
                >
                  {localize('com_tenant_settings_cred_replace')}
                </Button>
              </div>
            )}
            <Source>
              {localize(
                typedSecret === undefined
                  ? 'com_tenant_settings_login_in_vault'
                  : 'com_tenant_settings_login_unsaved',
              )}
            </Source>
          </SettingRow>
        </div>
      </Block>

      <Block
        title={localize('com_tenant_settings_login_who')}
        help={localize('com_tenant_settings_login_who_help')}
      >
        <div className={card}>
          <SettingRow
            label={localize('com_tenant_settings_login_domains')}
            help={localize('com_tenant_settings_login_domains_help')}
          >
            <Domains
              value={domains}
              owner={ownerDomain}
              onChange={(next) => p.onChange(DOMAINS, next)}
            />
            {edited(DOMAINS) ? (
              <Source>{localize('com_tenant_settings_login_modified')}</Source>
            ) : null}
          </SettingRow>
          <SettingRow
            label={localize('com_tenant_settings_login_who')}
            labelId="login-policy"
            help={localize('com_tenant_settings_login_policy_help')}
          >
            <Segmented
              label={localize('com_tenant_settings_login_who')}
              labelledBy="login-policy"
              value={policy}
              options={[
                { value: 'roster', label: localize('com_tenant_settings_login_policy_roster') },
                { value: 'domain', label: localize('com_tenant_settings_login_policy_domain') },
              ]}
              // Back to what is saved is no edit, the unset default included.
              onChange={(next) => p.onChange(POLICY, next === savedPolicy ? auth.joinPolicy : next)}
            />
            <Source>{localize(policySource)}</Source>
          </SettingRow>
        </div>
      </Block>

      <Block
        title={localize('com_tenant_settings_login_trial')}
        help={localize('com_tenant_settings_login_trial_help', { provider: providerName })}
      >
        <div className={card}>
          <SettingRow
            label={localize('com_tenant_settings_login_test')}
            help={localize('com_tenant_settings_login_test_help')}
          >
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              loading={start.isLoading}
              disabled={(typedId ?? savedId) === '' || (!view.data.secretSet && !typedSecret)}
              onClick={runTest}
            >
              {localize('com_tenant_settings_login_test')}
            </Button>
          </SettingRow>
          {start.error || answered.isError || waiting || result ? (
            <div className="py-3" aria-live="polite">
              {start.error ? <Callout tone="error">{problemText(start.error)}</Callout> : null}
              {answered.isError ? (
                <Callout tone="error">{problemText(answered.error)}</Callout>
              ) : null}
              {waiting ? (
                <p className="text-text-secondary text-sm">
                  {localize('com_tenant_settings_login_waiting')}{' '}
                  {test.url ? (
                    <a
                      href={test.url}
                      target="vera-signin-test"
                      rel="opener"
                      className="text-text-primary underline"
                    >
                      {localize('com_tenant_settings_login_open', { provider: providerName })}
                    </a>
                  ) : null}
                </p>
              ) : null}
              {result?.ok ? (
                <>
                  <p className="text-sm font-semibold">
                    {localize('com_tenant_settings_login_ok', {
                      time: formatTime(result.at, i18n.language),
                      provider: Provider,
                    })}
                  </p>
                  <Claims result={result} />
                </>
              ) : null}
              {result && !result.ok ? (
                <Callout tone="error" role="alert">
                  <p className="font-semibold">
                    {localize(FAILED[result.code] ?? FAILED.token, { provider: Provider })}
                  </p>
                  <p className="mt-1">
                    {localize(
                      newClient
                        ? 'com_tenant_settings_login_failed_new'
                        : 'com_tenant_settings_login_failed_saved',
                    )}
                  </p>
                  <TechnicalDetails text={result.detail} />
                </Callout>
              ) : null}
            </div>
          ) : null}
        </div>
      </Block>
    </div>
  );
}
