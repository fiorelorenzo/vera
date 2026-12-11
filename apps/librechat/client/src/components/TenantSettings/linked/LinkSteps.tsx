import { useEffect, useId, useRef, useState } from 'react';
import { CircleCheck, Copy, ExternalLink } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { InlineMark } from '~/components/Loading';
import { CONTROL, Callout, FormRow, SAVE } from '../ui';
import { problemText } from '../useTenantSettings';
import { QR_GIVE_UP, QR_REFRESH_S, clearsOnSend, clock, softError } from './ops';
import type { Flow, FlowErrorCode, InputField } from './ops';

/**
 * What each step of the pairing wizard shows (LOR-782). The dialog decides which step it is from the flow; these draw it. A code, a
 * password and an API hash are held by the field that takes them only until it sends them: the field is emptied as the request goes out
 * and nothing else here keeps, logs or puts them in an address.
 */

type Say = (key: any, values?: Record<string, string | number>) => string;

export const Waiting = ({ children }: { children: string }) => (
  <p role="status" className="flex items-center gap-2 text-sm">
    <InlineMark />
    {children}
  </p>
);

/** Numbered instructions, each one a line the person can follow without the others. */
const Steps = ({ lines, className }: { lines: string[]; className?: string }) => (
  <ol className={`flex list-decimal flex-col gap-1.5 pl-5 text-sm ${className ?? ''}`}>
    {lines.map((line) => (
      <li key={line} className="pl-1 break-words">
        {line}
      </li>
    ))}
  </ol>
);

const FIELD_PROBLEM: Partial<Record<FlowErrorCode, string>> = {
  bad_phone: 'com_tenant_settings_linked_err_bad_phone',
  bad_code: 'com_tenant_settings_linked_err_bad_code',
  bad_password: 'com_tenant_settings_linked_err_bad_password',
};

/** A step with one field and one button: the number, the code, the password. */
export function OneField({
  field,
  flow,
  label,
  help,
  type = 'text',
  inputMode,
  autoComplete,
  action,
  sending,
  requestError,
  onSend,
}: {
  field: InputField;
  flow: Flow | null;
  label: string;
  help?: string;
  type?: 'text' | 'tel' | 'password';
  inputMode?: 'numeric' | 'tel' | 'text';
  autoComplete: string;
  action: string;
  sending: boolean;
  requestError: unknown;
  onSend: (value: string) => void;
}) {
  const t = useLocalize();
  const id = useId();
  const [value, setValue] = useState('');
  const soft = flow ? softError(flow) : null;
  const reason = soft ? FIELD_PROBLEM[soft] : undefined;
  let problem: string | null = null;
  if (reason) problem = t(reason as never);
  else if (requestError) problem = problemText(requestError) || t('com_tenant_settings_error');
  const submit = () => {
    const text = value.trim();
    if (text === '' || sending) return;
    // Held only for the request: a code or a password is emptied as it is sent, the number stays to be corrected.
    if (clearsOnSend(field)) setValue('');
    onSend(text);
  };
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <FormRow htmlFor={id} label={label} help={help} problem={problem}>
        <Input
          id={id}
          // The step is the field: focus comes here when it opens, and is not lost to the page when the step before it goes.
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          className={CONTROL}
          type={type}
          inputMode={inputMode}
          autoComplete={autoComplete}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          value={value}
          aria-describedby={[help ? `${id}-help` : '', problem ? `${id}-problem` : '']
            .filter(Boolean)
            .join(' ')}
          aria-invalid={problem ? true : undefined}
          onChange={(e) => setValue(e.target.value)}
        />
      </FormRow>
      <Button
        type="submit"
        className={`${SAVE} w-full self-start sm:w-auto`}
        disabled={value.trim() === '' || sending}
      >
        {action}
      </Button>
    </form>
  );
}

/** Telegram's app key: four lines on its page, two fields, sent once. Without the right to save keys the fields are not offered. */
export function TelegramKey({
  canSave,
  saving,
  error,
  onSave,
}: {
  canSave: boolean;
  saving: boolean;
  error: unknown;
  onSave: (apiId: string, apiHash: string) => void;
}) {
  const t = useLocalize();
  const id = useId();
  const [apiId, setApiId] = useState('');
  const [apiHash, setApiHash] = useState('');
  const bad = error ? problemText(error) || t('com_tenant_settings_linked_key_bad') : null;
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!canSave || saving || apiId.trim() === '' || apiHash.trim() === '') return;
        const sentId = apiId.trim();
        const sentHash = apiHash.trim();
        // The hash is not rendered back: the field is emptied as the request goes out.
        setApiHash('');
        onSave(sentId, sentHash);
      }}
    >
      <p className="text-text-secondary text-sm">{t('com_tenant_settings_linked_key_intro')}</p>
      <Steps
        lines={[
          t('com_tenant_settings_linked_key_guide_1'),
          t('com_tenant_settings_linked_key_guide_2'),
          t('com_tenant_settings_linked_key_guide_3'),
          t('com_tenant_settings_linked_key_guide_4'),
        ]}
      />
      <Button
        type="button"
        variant="outline"
        className="min-h-11 w-full self-start sm:w-auto"
        onClick={() => window.open('https://my.telegram.org', '_blank', 'noopener,noreferrer')}
      >
        <ExternalLink aria-hidden="true" className="mr-2 h-4 w-4" />
        {t('com_tenant_settings_linked_key_open')}
      </Button>
      {canSave ? null : (
        <Callout tone="info">{t('com_tenant_settings_linked_key_need_right')}</Callout>
      )}
      <FormRow
        htmlFor={`${id}-id`}
        label={t('com_tenant_settings_linked_key_id_label')}
        help={t('com_tenant_settings_linked_key_id_help')}
      >
        <Input
          id={`${id}-id`}
          className={CONTROL}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          spellCheck={false}
          disabled={!canSave}
          value={apiId}
          aria-describedby={`${id}-id-help`}
          onChange={(e) => setApiId(e.target.value)}
        />
      </FormRow>
      <FormRow
        htmlFor={`${id}-hash`}
        label={t('com_tenant_settings_linked_key_hash_label')}
        help={t('com_tenant_settings_linked_key_hash_help')}
        problem={bad}
      >
        <Input
          id={`${id}-hash`}
          className={CONTROL}
          type="password"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          disabled={!canSave}
          value={apiHash}
          aria-describedby={`${id}-hash-help`}
          onChange={(e) => setApiHash(e.target.value)}
        />
      </FormRow>
      <Button
        type="submit"
        className={`${SAVE} w-full self-start sm:w-auto`}
        loading={saving}
        disabled={!canSave || apiId.trim() === '' || apiHash.trim() === ''}
      >
        {saving
          ? t('com_tenant_settings_linked_key_saving')
          : t('com_tenant_settings_linked_key_save')}
      </Button>
    </form>
  );
}

/** The QR a desktop shows: big, on the white tile the tokens give it, with the numbered instructions beside it and a text alternative. */
export function QrView({ qr, onNew }: { qr: string; onNew: () => void }) {
  const t = useLocalize();
  const seen = useRef(new Set<string>());
  seen.current.add(qr);
  const [age, setAge] = useState(0);
  useEffect(() => {
    setAge(0);
    const timer = setInterval(() => setAge((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [qr]);
  const left = Math.max(0, QR_REFRESH_S - age);
  const giveUp = seen.current.size >= QR_GIVE_UP;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
        <div className="bg-surface-qr shrink-0 rounded-2xl p-3 shadow-sm">
          <img
            src={qr}
            alt={t('com_tenant_settings_linked_wa_qr_alt')}
            data-testid="linked-qr"
            className="h-48 w-48 max-w-full [image-rendering:pixelated]"
          />
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          <p className="text-sm font-medium">{t('com_tenant_settings_linked_wa_qr_title')}</p>
          <Steps
            lines={[
              t('com_tenant_settings_linked_wa_qr_1'),
              t('com_tenant_settings_linked_wa_qr_2'),
              t('com_tenant_settings_linked_wa_qr_3'),
            ]}
          />
          <p role="status" className="text-text-secondary text-xs">
            {left > 0
              ? t('com_tenant_settings_linked_wa_qr_refresh', { seconds: left })
              : t('com_tenant_settings_linked_wa_qr_refreshing')}
          </p>
        </div>
      </div>
      {giveUp ? (
        <Callout tone="warn">
          <span className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <span className="min-w-0 flex-[1_1_12rem]">
              {t('com_tenant_settings_linked_wa_qr_unscanned')}
            </span>
            <Button type="button" variant="outline" className="min-h-11" onClick={onNew}>
              {t('com_tenant_settings_linked_wa_qr_new')}
            </Button>
          </span>
        </Callout>
      ) : null}
    </div>
  );
}

/** The 8-character code WhatsApp is given by the person, as large letters in two groups, with Copy. */
export function PairingCode({ code }: { code: string }) {
  const t = useLocalize();
  const [copied, setCopied] = useState(false);
  const half = Math.ceil(code.length / 2);
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm font-medium">{t('com_tenant_settings_linked_wa_code_title')}</p>
      <div className="flex flex-wrap items-center gap-3">
        <p
          data-testid="linked-pairing-code"
          aria-label={code.split('').join(' ')}
          className="border-border-light bg-surface-secondary rounded-lg border px-4 py-2 font-mono text-2xl tracking-widest select-all"
        >
          {code.slice(0, half)}
          <span aria-hidden="true"> </span>
          {code.slice(half)}
        </p>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          onClick={() => {
            navigator.clipboard
              ?.writeText(code)
              .then(() => setCopied(true))
              .catch(() => setCopied(false));
          }}
        >
          <Copy aria-hidden="true" className="mr-2 h-4 w-4" />
          {copied ? t('com_ui_copied') : t('com_ui_copy')}
        </Button>
      </div>
      <Steps
        lines={[
          t('com_tenant_settings_linked_wa_code_1'),
          t('com_tenant_settings_linked_wa_code_2'),
          t('com_tenant_settings_linked_wa_code_3'),
          t('com_tenant_settings_linked_wa_code_4'),
        ]}
      />
      <Waiting>{t('com_tenant_settings_linked_wa_waiting')}</Waiting>
    </div>
  );
}

/** The result of the Check step, or its wait. */
export function CheckStep({ flow }: { flow: Flow | null }) {
  const t = useLocalize();
  if (flow?.status === 'linked') {
    return (
      <Callout tone="ok" role="status">
        <span className="flex items-start gap-2">
          <CircleCheck aria-hidden="true" className="text-status-success mt-0.5 h-4 w-4 shrink-0" />
          <span className="flex flex-col gap-0.5">
            <span data-testid="linked-done">
              {flow.as
                ? t('com_tenant_settings_linked_done_as', { as: flow.as })
                : t('com_tenant_settings_linked_done')}
            </span>
            {flow.chats !== null ? (
              <span data-testid="linked-chats">
                {t('com_tenant_settings_linked_chats', { count: flow.chats })}
              </span>
            ) : null}
          </span>
        </span>
      </Callout>
    );
  }
  return <Waiting>{t('com_tenant_settings_linked_checking')}</Waiting>;
}

const FAILURE_TEXT: Record<FlowErrorCode, string> = {
  bad_phone: 'com_tenant_settings_linked_fail_bad_phone',
  bad_code: 'com_tenant_settings_linked_fail_bad_code',
  code_expired: 'com_tenant_settings_linked_fail_code_expired',
  bad_password: 'com_tenant_settings_linked_fail_bad_password',
  bad_key: 'com_tenant_settings_linked_fail_bad_key',
  wait: 'com_tenant_settings_linked_fail_wait',
  wrong_account: 'com_tenant_settings_linked_fail_wrong_account',
  unreachable: 'com_tenant_settings_linked_fail_unreachable',
  timeout: 'com_tenant_settings_linked_fail_timeout',
  no_docker: 'com_tenant_settings_linked_fail_no_docker',
  failed: 'com_tenant_settings_linked_fail_failed',
};

/** The sentence for a flow that ended without a link, by its code in the person's language; a wait carries its countdown. */
export function failureText(flow: Flow, t: Say, name: string, left: number): string {
  if (flow.errorCode === 'wait') return t(FAILURE_TEXT.wait, { time: clock(left) });
  if (flow.errorCode) return t(FAILURE_TEXT[flow.errorCode], { name });
  if (flow.status === 'expired') return t('com_tenant_settings_linked_fail_expired');
  if (flow.status === 'cancelled') return t('com_tenant_settings_linked_fail_cancelled');
  return t(FAILURE_TEXT.failed, { name });
}
