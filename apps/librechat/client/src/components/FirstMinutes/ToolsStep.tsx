/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The first minutes").
 *
 * The third screen: a row for each kind of help with the products this person has or may connect. A press opens the flow the
 * Connections page uses, in this screen's place, and comes back to the rows when it ends.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { CircleCheck } from 'lucide-react';
import { useRecoilValue } from 'recoil';
import { useSearchParams } from 'react-router-dom';
import { Button, StatusBadge } from '@librechat/client';
import type { ConnectionsState } from '~/components/TenantSettings/types';
import type { TranslationKeys } from '~/hooks';
import type { HelpAction, HelpKind, HelpProduct, HelpRow } from './help';
import { DoorWizard, doorOf, useResumeWizard, wizardAddress } from '~/components/Connections/door';
import { LinkAccountDialog } from '~/components/TenantSettings/linked/LinkAccountDialog';
import { useLinkedAccounts } from '~/components/TenantSettings/useLinkedAccounts';
import { PersonalScope } from '~/components/TenantSettings/personalScope';
import { JobStatus } from '~/components/TenantSettings/JobStatus';
import { Logo } from '~/components/Logo';
import { useLocalize } from '~/hooks';
import Title from './Title';
import store from '~/store';

const TITLES: Record<HelpKind, TranslationKeys> = {
  mail: 'com_welcome_tools_mail',
  messages: 'com_welcome_tools_messages',
  work: 'com_welcome_tools_work',
  code: 'com_welcome_tools_code',
};

/** The button of one connector, named for a screen reader by what it connects. */
function Connect({ name, onClick }: { name: string; onClick: () => void }) {
  const localize = useLocalize();
  return (
    <Button
      type="button"
      variant="outline"
      className="min-h-11 shrink-0"
      aria-label={localize('com_welcome_tools_connect_named', { 0: name })}
      onClick={onClick}
    >
      {localize('com_welcome_tools_connect')}
    </Button>
  );
}

function Connected() {
  const localize = useLocalize();
  return (
    <StatusBadge
      tone="success"
      icon={CircleCheck}
      label={localize('com_connections_state_connected')}
    />
  );
}

function Row({ row, onRun }: { row: HelpRow; onRun: (action: HelpAction) => void }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const title = localize(TITLES[row.kind]);
  const actionable = row.products.filter((product) => product.action);
  const names = row.products
    .map((product) =>
      product.id === 'google-workspace' ? localize('com_welcome_tools_google') : product.name,
    )
    .join(', ');
  const only = actionable.length === 1 ? actionable[0] : undefined;

  const run = (product: HelpProduct) => product.action && onRun(product.action);

  return (
    <li data-testid={`help-${row.kind}`}>
      <div className="flex min-h-16 items-center gap-3 py-2">
        <span className="flex w-20 shrink-0 -space-x-1" aria-hidden="true">
          {row.products.slice(0, 3).map((product) => (
            <Logo key={product.id} logo={product.logo} name={product.name} hue={product.id} />
          ))}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">{title}</p>
          <p className="text-text-secondary text-xs break-words">{names}</p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1 sm:flex-row sm:items-center sm:gap-2">
          {row.connected ? <Connected /> : null}
          {only ? <Connect name={only.name} onClick={() => run(only)} /> : null}
          {actionable.length > 1 ? (
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              aria-label={localize('com_welcome_tools_connect_named', { 0: title })}
              aria-expanded={open}
              aria-controls={open ? listId : undefined}
              onClick={() => setOpen((shown) => !shown)}
            >
              {localize('com_welcome_tools_connect')}
            </Button>
          ) : null}
        </div>
      </div>
      {open && actionable.length > 1 ? (
        <ul id={listId} className="flex flex-col gap-1 pb-3 sm:pl-23">
          {actionable.map((product) => (
            <li key={product.id} className="flex min-h-11 items-center gap-3">
              <Logo logo={product.logo} name={product.name} hue={product.id} size="sm" />
              <span className="min-w-0 flex-1 text-sm break-words">{product.name}</span>
              <Connect name={product.name} onClick={() => run(product)} />
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export default function ToolsStep({ rows, state }: { rows: HelpRow[]; state: ConnectionsState }) {
  const localize = useLocalize();
  const headingId = useId();
  const lang = useRecoilValue(store.lang);
  const [params, setParams] = useSearchParams();
  const [jobId, setJobId] = useState<string | null>(null);
  const [linking, setLinking] = useState<string | null>(null);
  const linked = useLinkedAccounts(linking !== null);
  const account = linked.data?.accounts.find((each) => each.server === linking);
  const door = doorOf(params, state);
  useResumeWizard();

  /* Opening a connection takes away the button that was pressed, and closing it the wizard's own: the focus goes to what
     took their place. */
  const frame = useRef<HTMLDivElement>(null);
  const wizard = useRef<HTMLDivElement>(null);
  const connecting = door != null;
  const wasConnecting = useRef(connecting);
  useEffect(() => {
    if (wasConnecting.current === connecting) {
      return;
    }
    wasConnecting.current = connecting;
    const heading = frame.current?.querySelector<HTMLElement>('[data-step-heading]');
    (connecting ? wizard.current : heading)?.focus();
  }, [connecting]);

  const open = (action: HelpAction) => {
    if (action.type === 'link') {
      setLinking(action.server);
      return;
    }
    setParams((current) => wizardAddress(current, action.door, action.extra), { replace: true });
  };

  return (
    <PersonalScope>
      <div ref={frame} className="mx-auto flex w-full max-w-xl flex-col gap-5">
        {jobId ? <JobStatus id={jobId} /> : null}
        {door ? (
          <div
            ref={wizard}
            tabIndex={-1}
            role="region"
            aria-label={localize('com_welcome_tools_title')}
            className="focus-visible:outline-hidden"
          >
            <DoorWizard
              door={door}
              state={state}
              lang={lang}
              onByAddress={() => open({ type: 'wizard', door: 'custom', extra: {} })}
              onJob={setJobId}
            />
          </div>
        ) : (
          <>
            <Title
              id={headingId}
              title={localize('com_welcome_tools_title')}
              text={localize('com_welcome_tools_text')}
            />
            <ul
              aria-labelledby={headingId}
              className="border-border-light divide-border-light divide-y border-y"
            >
              {rows.map((row) => (
                <Row key={row.kind} row={row} onRun={open} />
              ))}
            </ul>
            {state.may.supported ? (
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 self-start"
                onClick={() => open({ type: 'wizard', door: 'supported', extra: {} })}
              >
                {localize('com_welcome_tools_more')}
              </Button>
            ) : null}
          </>
        )}
        {account ? (
          <LinkAccountDialog account={account} onClose={() => setLinking(null)} onJob={setJobId} />
        ) : null}
      </div>
    </PersonalScope>
  );
}
