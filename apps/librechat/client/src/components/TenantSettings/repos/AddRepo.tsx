import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { Circle, CircleCheck, CircleX } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { useSearchParams } from 'react-router-dom';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { Wizard } from '../Wizard';
import { CONTROL, Callout, FormRow } from '../ui';
import { problemText } from '../useTenantSettings';
import { useAddRepo } from '../useRepos';
import type { JobRef, ReposAnswer } from '../useRepos';
import { OfferChecklist, rolesBody } from './Offered';
import { checkAddress } from './address';
import type { Rule } from './address';

type Enabled = Extract<ReposAnswer, { enabled: true }>;

const STEPS = ['address', 'offer', 'add'] as const;
type StepId = (typeof STEPS)[number];

/**
 * Adding a repository: three steps in an in-area page. What the person has chosen so far lives in the address
 * (`?area=repositories&add=1&step=offer&repo=...&only=reviewer`), so a reload resumes. There is nothing secret to type: a repository is
 * cloned, read and pushed to through the installation's GitHub app, so the person gives its address and says who is offered it, and the
 * area then shows whether the app is installed on it.
 */
export function AddRepo({
  answer,
  onClose,
  onDone,
}: {
  answer: Enabled;
  onClose: () => void;
  onDone: (job?: JobRef) => void;
}) {
  const localize = useLocalize();
  const [params, setParams] = useSearchParams();
  const add = useAddRepo();
  const addressId = useId();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  /** The address the service refused, with its words: the line stays under the address until the address changes. */
  const [refusal, setRefusal] = useState<{ address: string; message: string } | null>(null);

  const hosts = answer.extraHost ? [answer.host, answer.extraHost] : [answer.host];
  const address = params.get('repo') ?? '';
  const check = checkAddress(address, hosts);

  const roleNames = answer.roles.map((role) => role.name);
  const known = new Set(roleNames);
  const chosen = params.has('only')
    ? params.getAll('only').filter((name) => name !== '' && known.has(name))
    : roleNames;
  const offerReady = chosen.length > 0;
  /** Null is every role: nothing is sent, and the installation offers it to all of them. */
  const offered = rolesBody(chosen, roleNames);

  const askedStep = STEPS.find((id) => id === params.get('step')) ?? 'address';
  // A reload keeps the address and the choice: a step that needs what is missing falls back to the one that asks for it.
  const resumed = askedStep === 'add' && !offerReady ? 'offer' : askedStep;
  const step: StepId = check.ok ? resumed : 'address';
  const index = STEPS.indexOf(step);
  const canNext: Record<StepId, boolean> = {
    address: check.ok,
    offer: offerReady,
    add: true,
  };

  const patch = (changes: Record<string, string | null>) =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        for (const [name, value] of Object.entries(changes)) {
          if (value === null) next.delete(name);
          else next.set(name, value);
        }
        return next;
      },
      { replace: true },
    );
  /** The roles chosen live in the address as repeated `only`; every role chosen is no `only` at all, none chosen is an empty one. */
  const setOffer = (next: string[]) =>
    setParams(
      (current) => {
        const out = new URLSearchParams(current);
        out.delete('only');
        if (!roleNames.every((name) => next.includes(name))) {
          if (next.length === 0) out.set('only', '');
          for (const name of roleNames) if (next.includes(name)) out.append('only', name);
        }
        return out;
      },
      { replace: true },
    );
  const go = (id: StepId) => {
    setFailure(null);
    patch({ step: id });
  };

  const submit = () => {
    setBusy(true);
    setFailure(null);
    add
      .mutateAsync({
        url: address.trim(),
        shared: true,
        ...(offered ? { roles: offered } : {}),
        expectedRevision: answer.revision,
      })
      .then((result) => {
        add.reset();
        onDone(result.job);
      })
      .catch((error: unknown) => {
        const status = (error as { response?: { status?: number } } | null)?.response?.status;
        setFailure(error);
        if (status === 422 || status === 409) {
          setRefusal({ address, message: problemText(error) });
        }
        add.reset();
        if (status === 422 || status === 409) patch({ step: 'address' });
      })
      .finally(() => setBusy(false));
  };

  const refused = refusal && refusal.address === address ? refusal.message : null;
  const problem = failure ? problemText(failure) || localize('com_tenant_settings_error') : null;

  const ruleText = (rule: Rule) => {
    if (rule.id === 'https') return localize('com_tenant_settings_repos_rule_https');
    if (rule.id === 'host')
      return localize('com_tenant_settings_repos_rule_host', { host: hosts.join(' / ') });
    return check.name
      ? localize('com_tenant_settings_repos_rule_name', { name: check.name })
      : localize('com_tenant_settings_repos_rule_name_any');
  };

  const stepBody = () => {
    if (step === 'address') {
      return (
        <>
          <p className="text-sm">{localize('com_tenant_settings_repos_address_sentence')}</p>
          <FormRow
            label={localize('com_tenant_settings_repos_address_label')}
            htmlFor={addressId}
            help={localize('com_tenant_settings_repos_address_help', { host: answer.host })}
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
              onChange={(e) => {
                setFailure(null);
                patch({ repo: e.target.value === '' ? null : e.target.value });
              }}
            />
          </FormRow>
          <ul
            aria-label={localize('com_tenant_settings_repos_rules_label')}
            aria-live="polite"
            className="flex flex-col gap-1.5 text-sm"
          >
            {check.rules.map((rule) => (
              <CheckLine key={rule.id} state={rule.state} text={ruleText(rule)}>
                {rule.why ? localize(rule.why, { host: hosts.join(' / ') }) : null}
              </CheckLine>
            ))}
            {refused ? (
              <CheckLine state="bad" text={localize('com_tenant_settings_repos_rule_server')}>
                {refused}
              </CheckLine>
            ) : null}
          </ul>
        </>
      );
    }
    if (step === 'offer') {
      return (
        <>
          <p className="text-sm">{localize('com_tenant_settings_repos_offer_sentence')}</p>
          {roleNames.length > 1 ? (
            <OfferChecklist roles={roleNames} value={chosen} onChange={setOffer} />
          ) : (
            <p className="text-text-secondary text-sm">
              {localize('com_tenant_settings_repos_final_offer')}
            </p>
          )}
          <Callout tone="info" icon>
            {localize(
              answer.githubApp
                ? 'com_tenant_settings_repos_app_needed'
                : 'com_tenant_settings_repos_app_none_yet',
            )}
          </Callout>
        </>
      );
    }
    return (
      <>
        <p className="text-sm">
          {localize('com_tenant_settings_repos_final_sentence', { name: check.name ?? '' })}
        </p>
        <ul className="list-disc space-y-1 pl-5 text-sm">
          <li className="break-all">{address.trim()}</li>
          <li>{localize('com_tenant_settings_repos_final_clone')}</li>
          <li>{localize('com_tenant_settings_repos_final_fetch')}</li>
          <li>
            {offered
              ? localize('com_tenant_settings_repos_final_offer_roles', {
                  roles: offered.join(', '),
                })
              : localize('com_tenant_settings_repos_final_offer')}
          </li>
          <li>
            {localize(
              answer.githubApp
                ? 'com_tenant_settings_repos_final_app'
                : 'com_tenant_settings_repos_final_no_app',
            )}
          </li>
        </ul>
      </>
    );
  };

  return (
    <Wizard
      label={localize('com_tenant_settings_repos_add')}
      steps={[
        { id: 'address', label: localize('com_tenant_settings_repos_step_address') },
        { id: 'offer', label: localize('com_tenant_settings_repos_step_offer') },
        { id: 'add', label: localize('com_tenant_settings_repos_step_add') },
      ]}
      index={index}
      canNext={canNext[step]}
      busy={busy}
      doLabel={localize('com_tenant_settings_repos_do')}
      onBack={() => go(STEPS[Math.max(index - 1, 0)])}
      onNext={() => go(STEPS[Math.min(index + 1, STEPS.length - 1)])}
      onDo={submit}
      onCancel={onClose}
    >
      {stepBody()}
      {problem ? (
        <Callout tone="error" role="alert">
          <p>{problem}</p>
          <Button type="button" variant="outline" className="mt-2 min-h-11" onClick={submit}>
            {localize('com_tenant_settings_retry')}
          </Button>
        </Callout>
      ) : null}
    </Wizard>
  );
}

/** One line of a live checklist: a tick, a cross or a quiet circle, and its words, so a state is never colour alone. */
function CheckLine({
  state,
  text,
  children,
}: {
  state: 'ok' | 'bad' | 'wait';
  text: string;
  children?: ReactNode;
}) {
  const localize = useLocalize();
  const Icon = { ok: CircleCheck, bad: CircleX, wait: Circle }[state];
  const said = {
    ok: 'com_tenant_settings_repos_line_ok',
    bad: 'com_tenant_settings_repos_line_bad',
    wait: 'com_tenant_settings_repos_line_wait',
  } as const;
  return (
    <li className="flex items-start gap-2">
      <Icon
        aria-hidden="true"
        className={cn(
          'mt-0.5 h-4 w-4 shrink-0',
          state === 'ok' && 'text-status-success',
          state === 'bad' && 'text-status-error',
          state === 'wait' && 'text-text-secondary',
        )}
      />
      <span className="min-w-0">
        <span className={state === 'wait' ? 'text-text-secondary' : undefined}>
          <span className="sr-only">{localize(said[state])} </span>
          {text}
        </span>
        {children ? <span className="text-text-primary block text-xs">{children}</span> : null}
      </span>
    </li>
  );
}
