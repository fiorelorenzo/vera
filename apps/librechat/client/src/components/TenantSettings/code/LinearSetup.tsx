import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Button, Input } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import { useLocalize } from '~/hooks';
import { formatWhen } from '~/utils';
import { Block, Callout } from '../ui';
import { problemText, errorStatus } from '../useTenantSettings';
import { CopyValue, Step } from './blocks';
import { finishLinear, startLinear, useCodeWrite } from './useCodeAdmin';
import type { CodeChecks, LinearAnswer } from './useCodeAdmin';
import type { CodeInstallation } from './model';

const HASH = '#linear?';
/** Where the person is between making the app and saving its keys, so that leaving for Linear and coming back keeps it. */
const MADE = 'vera-code-linear-app';
const EVENTS = 'Agent session events, Inbox notifications, Permission changes';
const KEYS = ['clientId', 'clientSecret', 'webhookSecret'] as const;

type Outcome = LinearAnswer | { connected: false; problem: 'expired' | 'failed' };

/** What Linear sent the browser back with is in the address's fragment: asked once, then taken out of the address. */
function useReturn(): Outcome | null {
  const location = useLocation();
  const navigate = useNavigate();
  const client = useQueryClient();
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current || !location.hash.startsWith(HASH)) return;
    asked.current = true;
    const answer = Object.fromEntries(new URLSearchParams(location.hash.slice(HASH.length)));
    navigate({ pathname: location.pathname, search: location.search }, { replace: true });
    finishLinear(answer).then(
      (result) => {
        setOutcome(result);
        void client.invalidateQueries(['tenant-code-checks']);
      },
      (error: unknown) =>
        setOutcome({
          connected: false,
          problem: errorStatus(error) === 409 ? 'expired' : 'failed',
        }),
    );
  }, [location, navigate, client]);
  return outcome;
}

function Result({ outcome }: { outcome: Outcome }) {
  const localize = useLocalize();
  if (outcome.connected) {
    return (
      <Callout tone="ok" icon role="status">
        {localize('com_tenant_settings_code_linear_connected', { workspace: outcome.workspace })}
      </Callout>
    );
  }
  return (
    <Callout tone={outcome.problem === 'denied' ? 'warn' : 'error'} icon role="alert">
      {localize(`com_tenant_settings_code_linear_${outcome.problem}`)}
    </Callout>
  );
}

/**
 * Connecting Vera in Linear: make the app there, paste its three keys, approve it. Drawn until the app is connected, and whenever Linear
 * stops taking it.
 */
export default function LinearSetup({
  domain,
  installation,
  checks,
  lang,
  onJob,
}: {
  domain: string;
  installation: CodeInstallation | undefined;
  checks: CodeChecks | undefined;
  lang: string;
  onJob: (id: string) => void;
}) {
  const localize = useLocalize();
  const outcome = useReturn();
  const [made, setMade] = useState(() => sessionStorage.getItem(MADE) === 'yes');
  /* With a tracker already there the steps open only when asked, or when this person is half way through them. */
  const [asked, setAsked] = useState(() => sessionStorage.getItem(MADE) === 'yes');
  const [changing, setChanging] = useState(false);
  const [typed, setTyped] = useState<Record<(typeof KEYS)[number], string>>({
    clientId: '',
    clientSecret: '',
    webhookSecret: '',
  });
  const [going, setGoing] = useState<'idle' | 'busy' | 'failed' | 'elsewhere'>('idle');
  const save = useCodeWrite<typeof typed>('linear', onJob);
  const connected = checks?.linear.find((each) => each.id === installation?.id)?.connected;
  const refusedAt = checks?.webhookRefusedAt;
  let step = 1;
  if (installation && !changing) step = 3;
  else if (made || changing) step = 2;
  useEffect(() => {
    if (connected) sessionStorage.removeItem(MADE);
  }, [connected]);
  /* Keys under names Settings does not own were put there by hand: changing them is done by hand too. */
  const byHand = Object.values(installation?.app ?? {}).some(
    (ref) => !String(ref).startsWith('VERA_CODE_'),
  );
  const remember = (value: boolean) => {
    sessionStorage.setItem(MADE, value ? 'yes' : 'no');
    setMade(value);
  };
  const approve = () => {
    if (!installation) return;
    setGoing('busy');
    startLinear(installation.id).then(
      ({ url }) => window.location.assign(url),
      (error: { response?: { data?: { error?: string } } }) =>
        setGoing(error?.response?.data?.error === 'main_domain' ? 'elsewhere' : 'failed'),
    );
  };
  const refused = refusedAt ? (
    <Callout tone="error" icon className="mt-3">
      {localize('com_tenant_settings_code_webhook_refused', { when: formatWhen(refusedAt, lang) })}
    </Callout>
  ) : null;
  /* Connected, or not yet known to be or not: nothing to walk through. */
  if (installation && connected !== false && !changing) {
    return outcome || refused ? (
      <div className="mt-4">
        {outcome ? <Result outcome={outcome} /> : null}
        {refused}
      </div>
    ) : null;
  }
  if (installation && !asked) {
    return (
      <div className="mt-4">
        {outcome ? <Result outcome={outcome} /> : null}
        {refused}
        <Callout tone="warn" icon className="mt-3">
          {localize('com_tenant_settings_code_linear_not_connected')}
        </Callout>
        <div className="mt-2 flex justify-end">
          <Button
            variant="outline"
            className="min-h-11"
            onClick={() => {
              sessionStorage.setItem(MADE, 'yes');
              setAsked(true);
            }}
          >
            {localize('com_tenant_settings_code_linear_title')}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <Block
      title={localize('com_tenant_settings_code_linear_title')}
      help={localize('com_tenant_settings_code_linear_help')}
    >
      {outcome ? (
        <div className="mb-2">
          <Result outcome={outcome} />
        </div>
      ) : null}
      {refused}
      <ol className="divide-border-light border-border-light divide-y rounded-lg border px-4">
        <Step
          number={1}
          done={step > 1}
          current={step === 1}
          title={localize('com_tenant_settings_code_linear_step_app')}
        >
          <p className="text-text-secondary text-xs">
            {localize('com_tenant_settings_code_linear_step_app_help')}
          </p>
          <CopyValue label={localize('com_tenant_settings_code_name_field')} value="Vera" />
          <CopyValue
            label={localize('com_tenant_settings_code_redirect_uri')}
            value={`https://${domain}/api/tenant/code/linear/callback`}
          />
          <CopyValue
            label={localize('com_tenant_settings_code_webhook_url')}
            value={`https://${domain}/hooks/linear`}
          />
          <CopyValue label={localize('com_tenant_settings_code_linear_events')} value={EVENTS} />
          <div className="flex flex-wrap justify-end gap-2">
            <Button asChild variant="outline" className="min-h-11">
              <a href="https://linear.app/settings/api" target="_blank" rel="noreferrer">
                {localize('com_tenant_settings_code_linear_open')}
              </a>
            </Button>
            <Button variant="submit" className="min-h-11" onClick={() => remember(true)}>
              {localize('com_tenant_settings_code_linear_made')}
            </Button>
          </div>
        </Step>
        <Step
          number={2}
          done={step > 2}
          current={step === 2}
          title={localize('com_tenant_settings_code_linear_step_keys')}
        >
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              save.mutate(typed, {
                onSuccess: () => {
                  setTyped({ clientId: '', clientSecret: '', webhookSecret: '' });
                  setChanging(false);
                },
              });
            }}
          >
            {KEYS.map((name) => (
              <label
                key={name}
                className="grid gap-1.5 text-sm font-medium md:grid-cols-[14rem_1fr] md:items-center md:gap-3"
              >
                {localize(`com_tenant_settings_code_linear_${name}`)}
                <Input
                  type={name === 'clientId' ? 'text' : 'password'}
                  autoComplete="new-password"
                  className="h-11"
                  value={typed[name]}
                  onChange={(event) => setTyped({ ...typed, [name]: event.target.value })}
                />
              </label>
            ))}
            <p className="text-text-secondary text-xs">
              {localize('com_tenant_settings_code_keys_kept')}
            </p>
            {save.error ? (
              <Callout tone="error" icon>
                {problemText(save.error)}
              </Callout>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => (changing ? setChanging(false) : remember(false))}
              >
                {localize('com_tenant_settings_code_back')}
              </Button>
              <Button
                type="submit"
                variant="submit"
                className="min-h-11"
                disabled={save.isLoading || KEYS.some((name) => typed[name].trim() === '')}
              >
                {localize('com_tenant_settings_code_keys_save')}
              </Button>
            </div>
          </form>
        </Step>
        <Step
          number={3}
          done={false}
          current={step === 3}
          title={localize('com_tenant_settings_code_linear_step_approve')}
        >
          <p className="text-text-secondary text-xs">
            {localize('com_tenant_settings_code_linear_step_approve_help')}
          </p>
          {going === 'elsewhere' ? (
            <Callout tone="warn" icon>
              {localize('com_tenant_settings_code_linear_main_domain', {
                address: `https://${domain}`,
              })}
            </Callout>
          ) : null}
          {going === 'failed' ? (
            <Callout tone="warn" icon>
              {localize('com_tenant_settings_code_linear_not_ready')}
            </Callout>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            {byHand ? null : (
              <Button variant="outline" className="min-h-11" onClick={() => setChanging(true)}>
                {localize('com_tenant_settings_code_linear_change_keys')}
              </Button>
            )}
            <Button
              variant="submit"
              className="min-h-11"
              disabled={going === 'busy'}
              onClick={approve}
            >
              {localize('com_tenant_settings_code_linear_approve')}
            </Button>
          </div>
        </Step>
      </ol>
    </Block>
  );
}
