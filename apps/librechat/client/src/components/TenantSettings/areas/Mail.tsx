import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { CircleAlert, CircleCheck, CircleHelp, CircleX } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { cn } from '~/utils';
import { Segmented } from '../Choices';
import { currentValue, stage, stageSecret } from '../ops';
import type { Staged } from '../ops';
import { AreaIntro, AreaLoading, Block, Callout, SettingRow, TechnicalDetails, card } from '../ui';
import { mailProblemKey } from '../people/MailNote';
import { useDnsCheck, useMail, useMailTest } from '../useMail';
import type { DnsRecord, DnsState, MailAnswer, MailDraft, MailTest } from '../useMail';
import type { AreaProps } from './types';

const PASSWORD_REF = 'MAIL_PASSWORD';

type Mail = {
  host?: string;
  port?: number;
  security?: string;
  from?: string;
  user?: string;
  dkimSelector?: string;
};
type Field = keyof Mail;

const PORTS: Record<string, number> = { starttls: 587, tls: 465, none: 25 };

/** What the page shows of the server: the staged value, else the saved one. */
function useDraft({ state, staged, onChange, onFile }: AreaProps) {
  const config = state.config;
  const saved: Mail | undefined = config.mail;
  const edited = Object.values(staged.edits).filter((edit) => edit.path[0] === 'mail');
  const removed = edited.some((edit) => edit.path.length === 1);
  const on = !removed && (saved !== undefined || edited.length > 0);
  const value = <K extends Field>(key: K): Mail[K] =>
    currentValue(config, staged, ['mail', key]) as Mail[K];
  const dirty = (key: Field) => JSON.stringify(['mail', key]) in staged.edits;
  const set = (key: Field, next: unknown) => onChange(['mail', key], next);
  /** Turning mail on or off starts from the saved settings again: what was typed is not sent. */
  const setOn = (next: boolean) =>
    onFile((current: Staged) => {
      const edits = Object.fromEntries(
        Object.entries(current.edits).filter(([, edit]) => edit.path[0] !== 'mail'),
      );
      const secrets = { ...current.secrets };
      delete secrets[PASSWORD_REF];
      const { secrets: _typed, ...rest } = current;
      let result: Staged = {
        ...rest,
        edits,
        ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
      };
      if (!next) return stage(result, config, ['mail'], undefined);
      if (saved === undefined) {
        result = stage(result, config, ['mail', 'security'], 'starttls');
        result = stage(result, config, ['mail', 'port'], PORTS.starttls);
      }
      return result;
    });
  const secret = (next: string) => onFile((s) => stageSecret(s, PASSWORD_REF, next));
  return { saved, on, value, dirty, set, setOn, secret, password: staged.secrets?.[PASSWORD_REF] };
}

type Draft = ReturnType<typeof useDraft>;

function Row({
  id,
  label,
  help,
  mark,
  children,
}: {
  id: string;
  label: string;
  help?: string;
  mark?: string | null;
  children: ReactNode;
}) {
  return (
    <SettingRow label={label} labelId={id} help={help}>
      {children}
      {mark ? <p className="text-text-secondary mt-1 text-xs">{mark}</p> : null}
    </SettingRow>
  );
}

function TextRow({
  draft,
  field,
  label,
  help,
  placeholder,
  type = 'text',
}: {
  draft: Draft;
  field: 'host' | 'from' | 'user' | 'dkimSelector';
  label: TranslationKeys;
  help?: TranslationKeys;
  placeholder?: string;
  type?: 'text' | 'email';
}) {
  const localize = useLocalize();
  const id = `mail-${field}`;
  return (
    <Row
      id={id}
      label={localize(label)}
      help={help ? localize(help) : undefined}
      mark={draft.dirty(field) ? localize('com_tenant_settings_storage_edited') : null}
    >
      <Input
        aria-labelledby={id}
        type={type}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        className="h-11"
        placeholder={placeholder}
        value={draft.value(field) ?? ''}
        onChange={(e) =>
          draft.set(
            field,
            e.target.value === '' && draft.saved?.[field] === undefined
              ? undefined
              : e.target.value || undefined,
          )
        }
      />
    </Row>
  );
}

/** The password: saved and never read back, or the field to type a new one into. */
function Password({ draft, data }: { draft: Draft; data: MailAnswer }) {
  const localize = useLocalize();
  const [replacing, setReplacing] = useState(false);
  /** A save reads the saved state again, and what it replaced is no longer being replaced. */
  useEffect(() => setReplacing(false), [data]);
  const saved = data.passwordSaved && draft.saved?.user !== undefined;
  return (
    <Row
      id="mail-password"
      label={localize('com_tenant_settings_mail_password')}
      mark={localize('com_tenant_settings_storage_vault')}
    >
      {!saved || replacing ? (
        <Input
          aria-labelledby="mail-password"
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          className="h-11"
          value={draft.password ?? ''}
          onChange={(e) => draft.secret(e.target.value)}
        />
      ) : (
        <p className="text-status-success text-sm font-medium">
          {localize('com_tenant_settings_storage_secret_saved')}
        </p>
      )}
      {saved ? (
        <Button
          variant="outline"
          className="mt-2 min-h-11"
          onClick={() => {
            if (replacing) draft.secret('');
            setReplacing(!replacing);
          }}
        >
          {replacing ? localize('com_ui_cancel') : localize('com_tenant_settings_cred_replace')}
        </Button>
      ) : null}
    </Row>
  );
}

function Server({ draft, data }: { draft: Draft; data: MailAnswer }) {
  const localize = useLocalize();
  const security = draft.value('security') ?? 'starttls';
  return (
    <Block title={localize('com_tenant_settings_mail_server_title')}>
      <div className={card}>
        <Row id="mail-on" label={localize('com_tenant_settings_mail_send')}>
          <Segmented
            label="mail-on"
            labelledBy="mail-on"
            value={draft.on ? 'on' : 'off'}
            onChange={(next) => draft.setOn(next === 'on')}
            options={[
              { value: 'off', label: localize('com_tenant_settings_mail_off') },
              { value: 'on', label: localize('com_tenant_settings_mail_smtp') },
            ]}
          />
        </Row>
        {draft.on ? (
          <>
            <TextRow
              draft={draft}
              field="host"
              label="com_tenant_settings_mail_host"
              placeholder="smtp.example.com"
            />
            <Row id="mail-security" label={localize('com_tenant_settings_mail_security')}>
              <Segmented
                label="mail-security"
                labelledBy="mail-security"
                value={security}
                onChange={(next) => {
                  draft.set('security', next);
                  /* The port follows the choice while it is one of the usual ones. */
                  const port = draft.value('port');
                  if (port === undefined || Object.values(PORTS).includes(port)) {
                    draft.set('port', PORTS[next]);
                  }
                }}
                options={[
                  { value: 'starttls', label: 'STARTTLS' },
                  { value: 'tls', label: 'TLS' },
                  { value: 'none', label: localize('com_tenant_settings_mail_security_none') },
                ]}
              />
            </Row>
            <Row
              id="mail-port"
              label={localize('com_tenant_settings_mail_port')}
              mark={draft.dirty('port') ? localize('com_tenant_settings_storage_edited') : null}
            >
              <Input
                aria-labelledby="mail-port"
                inputMode="numeric"
                autoComplete="off"
                className="h-11"
                value={draft.value('port') ?? ''}
                onChange={(e) => {
                  const digits = e.target.value.replace(/\D/g, '').slice(0, 5);
                  draft.set('port', digits === '' ? undefined : Number(digits));
                }}
              />
            </Row>
            <TextRow
              draft={draft}
              field="from"
              type="email"
              label="com_tenant_settings_mail_from"
              placeholder="vera@example.com"
            />
            <TextRow
              draft={draft}
              field="user"
              label="com_tenant_settings_mail_user"
              help="com_tenant_settings_mail_user_help"
            />
            {draft.value('user') ? <Password draft={draft} data={data} /> : null}
          </>
        ) : null}
      </div>
    </Block>
  );
}

/** The reasons a test is refused before anything is sent. */
const REFUSED: Record<string, TranslationKeys> = {
  bad_server: 'com_tenant_settings_mail_refused_server',
  bad_from: 'com_tenant_settings_mail_refused_from',
  bad_security: 'com_tenant_settings_mail_refused_security',
  no_password: 'com_tenant_settings_mail_refused_password',
  no_public_address: 'com_tenant_settings_mail_no_address',
};

function TestResult({ result }: { result: MailTest }) {
  const localize = useLocalize();
  if (result.state === 'sent') {
    return (
      <Callout tone="ok" icon role="status" className="break-words">
        {localize('com_tenant_settings_mail_test_sent', { email: result.to })}
      </Callout>
    );
  }
  return (
    <Callout tone="error" icon className="break-words">
      <p>
        {localize('com_tenant_settings_mail_not_sent', {
          why: localize(mailProblemKey(result)),
        })}
      </p>
      <TechnicalDetails text={result.detail} />
    </Callout>
  );
}

function Test({ draft, data }: { draft: Draft; data: MailAnswer }) {
  const localize = useLocalize();
  const test = useMailTest();
  const [asked, setAsked] = useState('');
  const request: MailDraft = {
    host: draft.value('host'),
    port: draft.value('port'),
    security: draft.value('security'),
    from: draft.value('from'),
    user: draft.value('user'),
    password: draft.password,
  };
  /** A result answers for what was asked: once the form changes it is not shown. */
  const current = asked === JSON.stringify(request);
  const code = (test.error as { response?: { data?: { code?: string } } } | null)?.response?.data
    ?.code;
  return (
    <Block
      title={localize('com_tenant_settings_mail_test_title')}
      help={localize('com_tenant_settings_mail_test_help', { email: data.email })}
    >
      <Button
        variant="outline"
        className="min-h-11"
        loading={test.isLoading}
        disabled={!request.host || !request.from}
        onClick={() => {
          setAsked(JSON.stringify(request));
          test.mutate(request);
        }}
      >
        {localize('com_tenant_settings_mail_test_button')}
      </Button>
      <div className="mt-3">
        {current && test.data ? <TestResult result={test.data} /> : null}
        {current && test.isError ? (
          <Callout tone="error" icon>
            {localize((code && REFUSED[code]) || 'com_tenant_settings_mail_test_failed')}
          </Callout>
        ) : null}
      </div>
    </Block>
  );
}

const DNS_STATE: Record<
  DnsState,
  { icon: typeof CircleCheck; tone: string; key: TranslationKeys }
> = {
  ok: { icon: CircleCheck, tone: 'text-status-success', key: 'com_tenant_settings_mail_dns_ok' },
  missing: {
    icon: CircleX,
    tone: 'text-status-error',
    key: 'com_tenant_settings_mail_dns_missing',
  },
  several: {
    icon: CircleAlert,
    tone: 'text-status-warning',
    key: 'com_tenant_settings_mail_dns_several',
  },
  weak: {
    icon: CircleAlert,
    tone: 'text-status-warning',
    key: 'com_tenant_settings_mail_dns_weak',
  },
  unknown: {
    icon: CircleHelp,
    tone: 'text-text-secondary',
    key: 'com_tenant_settings_mail_dns_unknown',
  },
  no_selector: {
    icon: CircleHelp,
    tone: 'text-text-secondary',
    key: 'com_tenant_settings_mail_dns_no_selector',
  },
};

const RECORD_HELP: Record<DnsRecord['id'], TranslationKeys> = {
  spf: 'com_tenant_settings_mail_dns_spf',
  dkim: 'com_tenant_settings_mail_dns_dkim',
  dmarc: 'com_tenant_settings_mail_dns_dmarc',
};

function DnsRow({ record }: { record: DnsRecord }) {
  const localize = useLocalize();
  const state = DNS_STATE[record.state];
  const Icon = state.icon;
  return (
    <li className="py-3" data-testid={`mail-dns-${record.id}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="text-sm font-medium">{record.id.toUpperCase()}</span>
        <span className={cn('flex items-center gap-1.5 text-sm', state.tone)}>
          <Icon aria-hidden="true" className="h-4 w-4" />
          {localize(state.key)}
        </span>
      </div>
      <p className="text-text-secondary mt-0.5 text-xs">{localize(RECORD_HELP[record.id])}</p>
      <dl className="mt-2 grid gap-x-3 gap-y-1 text-xs sm:grid-cols-[8rem_minmax(0,1fr)]">
        <dt className="text-text-secondary">{localize('com_tenant_settings_mail_dns_name')}</dt>
        <dd className="font-mono break-all">{record.name}</dd>
        <dt className="text-text-secondary">{localize('com_tenant_settings_mail_dns_value')}</dt>
        <dd className={cn('break-all', record.value && 'font-mono')}>
          {record.value ?? localize('com_tenant_settings_mail_dns_from_service')}
        </dd>
        {record.found ? (
          <>
            <dt className="text-text-secondary">
              {localize('com_tenant_settings_mail_dns_found')}
            </dt>
            <dd className="font-mono break-all">{record.found}</dd>
          </>
        ) : null}
      </dl>
    </li>
  );
}

function Domain({ draft }: { draft: Draft }) {
  const localize = useLocalize();
  const check = useDnsCheck();
  const [asked, setAsked] = useState('');
  const from = draft.value('from') ?? '';
  const request = { from, dkimSelector: draft.value('dkimSelector') };
  const current = asked === JSON.stringify(request);
  return (
    <Block
      title={localize('com_tenant_settings_mail_dns_title')}
      help={localize('com_tenant_settings_mail_dns_help')}
    >
      <div className={card}>
        <TextRow
          draft={draft}
          field="dkimSelector"
          label="com_tenant_settings_mail_selector"
          help="com_tenant_settings_mail_selector_help"
        />
      </div>
      <Button
        variant="outline"
        className="mt-3 min-h-11"
        loading={check.isLoading}
        disabled={!from.includes('@')}
        onClick={() => {
          setAsked(JSON.stringify(request));
          check.mutate(request);
        }}
      >
        {localize('com_tenant_settings_mail_dns_button')}
      </Button>
      {current && check.isError ? (
        <Callout tone="error" className="mt-3">
          {localize('com_tenant_settings_mail_dns_failed')}
        </Callout>
      ) : null}
      {current && check.data ? (
        <ul className={cn(card, 'mt-3')} role="status">
          {check.data.records.map((record) => (
            <DnsRow key={record.id} record={record} />
          ))}
        </ul>
      ) : null}
    </Block>
  );
}

/** For whoever reads settings and is not the owner: whether mail goes out, and who may change it. */
function ReadOnly({ saved }: { saved?: Mail }) {
  const localize = useLocalize();
  return (
    <div className={cn(card, 'py-3')} data-testid="mail-readonly">
      <p className="text-sm font-medium break-words">
        {saved
          ? localize('com_tenant_settings_mail_readonly_on', {
              from: saved.from ?? '',
              host: saved.host ?? '',
            })
          : localize('com_tenant_settings_mail_readonly_off')}
      </p>
      <p className="text-text-secondary mt-1 text-xs">
        {localize('com_tenant_settings_mail_readonly_owner')}
      </p>
    </div>
  );
}

function Owner(p: AreaProps & { data: MailAnswer }) {
  const localize = useLocalize();
  const draft = useDraft(p);
  return (
    <>
      {p.data.publicAddress ? null : (
        <Callout tone="warn" className="mb-4">
          {localize('com_tenant_settings_mail_no_address')}
        </Callout>
      )}
      <Server draft={draft} data={p.data} />
      {draft.on ? (
        <>
          <Test draft={draft} data={p.data} />
          <Domain draft={draft} />
        </>
      ) : null}
    </>
  );
}

export default function Mail(p: AreaProps) {
  const localize = useLocalize();
  const mail = useMail();
  const body = () => {
    if (mail.isError) {
      return <Callout tone="error">{localize('com_tenant_settings_unavailable')}</Callout>;
    }
    if (!mail.data) return <AreaLoading />;
    if (!mail.data.owner) return <ReadOnly saved={p.state.config.mail} />;
    return <Owner {...p} data={mail.data} />;
  };
  return (
    <>
      <AreaIntro
        title={localize('com_tenant_settings_area_mail')}
        text={localize('com_tenant_settings_area_mail_text')}
      />
      {body()}
    </>
  );
}
