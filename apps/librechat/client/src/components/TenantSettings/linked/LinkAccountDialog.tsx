import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { Callout, SAVE, StepDialog } from '../ui';
import { problemText } from '../useTenantSettings';
import { useLinkFlow, saveTelegramKey } from '../useLinkFlow';
import { LINKED_KEY, useLinkedAccounts } from '../useLinkedAccounts';
import {
  CheckStep,
  OneField,
  PairingCode,
  QrView,
  TelegramKey,
  Waiting,
  failureText,
} from './LinkSteps';
import {
  KIND_TITLE,
  fieldOf,
  firstStep,
  hasFailed,
  isFlowActive,
  refusalCode,
  startBody,
  stepsOf,
  telegramStep,
  waitLeft,
  whatsappStep,
} from './ops';
import type { Account, Flow, Method, StepId } from './ops';

/**
 * Linking one's own WhatsApp or Telegram account (LOR-782, LOR-937), as one dialog in the frame of the other wizards that follows the
 * service's flow. WhatsApp: Before you start, Link (the QR, or a number and the code to type into WhatsApp; on a phone the number comes
 * first, since a phone cannot scan its own screen), Check. Telegram: Key (only while the installation holds no Telegram application), Number, Code,
 * Password (only when Telegram asks), Check. The flow is read every two seconds; closing the dialog on a flow that goes on cancels it.
 */

const STEP_TITLE = {
  before: 'com_tenant_settings_linked_step_before',
  link: 'com_tenant_settings_linked_step_link',
  key: 'com_tenant_settings_linked_step_key',
  number: 'com_tenant_settings_linked_step_number',
  code: 'com_tenant_settings_linked_step_code',
  password: 'com_tenant_settings_linked_step_password',
  check: 'com_tenant_settings_linked_step_check',
} as const;

const CODE_VIA = {
  app: 'com_tenant_settings_linked_tg_code_via_app',
  sms: 'com_tenant_settings_linked_tg_code_via_sms',
  call: 'com_tenant_settings_linked_tg_code_via_call',
  other: 'com_tenant_settings_linked_tg_code_via_generic',
} as const;

/** A phone cannot scan its own screen: under the width of the tablet layout the WhatsApp step opens on the number. */
const PHONE_QUERY = '(max-width: 767px)';
const onPhone = (): boolean =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia(PHONE_QUERY).matches;

/** Seconds of a Telegram wait still to go, ticking once a second while there is one. */
function useWaitLeft(flow: Flow | null, arrivedAt: number): number {
  const waiting = flow?.errorCode === 'wait' && flow.waitSeconds !== null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!waiting) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waiting, arrivedAt]);
  return waitLeft(flow, arrivedAt, now);
}

export function LinkAccountDialog({
  account,
  onClose,
  onJob,
}: {
  account: Account;
  onClose: () => void;
  onJob: (id: string) => void;
}) {
  const t = useLocalize();
  const queryClient = useQueryClient();
  const link = useLinkFlow();
  const { flow } = link;
  const name = KIND_TITLE[account.kind];
  const whatsapp = account.kind === 'whatsapp';

  // The list as it is now (it is read while the installation's Telegram application is being taken up); `account` is what the person opened.
  const listed = useLinkedAccounts().data;
  const telegram = listed?.telegram ?? { needsKey: false, keyPending: false, canSaveKey: false };
  // Whether the application was still to be saved when the dialog opened: the Key step is shown for as long as that stands.
  const [neededKey] = useState(telegram.needsKey);

  const resume = account.flow !== null && isFlowActive(account.flow.status) ? account.flow : null;
  const [started, setStarted] = useState(resume !== null);
  const [method, setMethod] = useState<Method>(resume?.method ?? (onPhone() ? 'code' : 'qr'));
  // A start the service refused as already linked (the list was out of date) is repeated with the replace the person chose.
  const [force, setForce] = useState(false);
  const [keySaved, setKeySaved] = useState(false);
  const [savingKey, setSavingKey] = useState(false);
  const [keyError, setKeyError] = useState<unknown>(null);
  const alive = useRef(true);
  const begun = useRef(false);
  const lastStep = useRef<StepId>(firstStep(account.kind, neededKey));
  const sawPassword = useRef(false);

  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  // Telegram: the flow starts when the dialog opens, or once the key it was waiting for is saved and the service runs with it.
  const keyStep =
    !whatsapp &&
    resume === null &&
    neededKey &&
    !(keySaved && !telegram.needsKey && !telegram.keyPending);
  useEffect(() => {
    if (whatsapp || keyStep || begun.current) return;
    begun.current = true;
    link.begin(startBody(account, null), resume);
    // Started once, when nothing is left to wait for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyStep]);

  useEffect(() => {
    if (resume && whatsapp) link.begin({}, resume);
    // A reloaded page takes up the open WhatsApp flow once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const left = useWaitLeft(flow, link.arrivedAt);
  if (flow?.status === 'password') sawPassword.current = true;

  const close = () => {
    link.leave();
    queryClient.invalidateQueries(LINKED_KEY);
    onClose();
  };
  const launch = (how: Method | null, phone?: string, replace = force) =>
    link.begin({ ...startBody(account, how, phone), ...(replace ? { replace: true } : {}) }, null);
  const restart = (replace = force) => {
    link.leave();
    begun.current = true;
    if (!whatsapp) launch(null, undefined, replace);
    else if (method === 'qr') launch('qr', undefined, replace);
  };
  const chooseQr = () => {
    link.leave();
    setMethod('qr');
    launch('qr');
  };
  const chooseCode = () => {
    link.leave();
    setMethod('code');
  };
  const switchWay = () => {
    if (link.starting) return;
    if (method === 'qr') chooseCode();
    else chooseQr();
  };
  const saveKey = (apiId: string, apiHash: string) => {
    setSavingKey(true);
    setKeyError(null);
    saveTelegramKey(apiId, apiHash)
      .then((saved) => {
        if (!alive.current) return;
        setKeySaved(true);
        onJob(saved.job.id);
        queryClient.invalidateQueries(LINKED_KEY);
      })
      .catch((error: unknown) => alive.current && setKeyError(error))
      .finally(() => alive.current && setSavingKey(false));
  };

  const failed = flow !== null && hasFailed(flow);
  const broken = Boolean(link.startError || link.pollError);
  const steps = stepsOf(account.kind, neededKey && resume === null, sawPassword.current);
  const stepId = whatsapp
    ? whatsappStep(flow, started, lastStep.current)
    : telegramStep(flow, keyStep, lastStep.current);
  if (!failed && !broken) lastStep.current = stepId;
  const step = Math.max(0, steps.indexOf(stepId));

  const sendInput = (field: 'phone' | 'code' | 'password') => (value: string) =>
    link.send(field, value);

  const phoneHelp = onPhone()
    ? `${t('com_tenant_settings_linked_wa_phone_help')} ${t('com_tenant_settings_linked_wa_phone_on_phone')}`
    : t('com_tenant_settings_linked_wa_phone_help');
  let content;
  if (link.startError || link.pollError) {
    const error = link.startError ?? link.pollError;
    content =
      refusalCode(error) === 'already_linked' ? (
        <Callout tone="warn">
          {problemText(error) || t('com_tenant_settings_linked_already')}
        </Callout>
      ) : (
        <Callout tone="error">{problemText(error) || t('com_tenant_settings_error')}</Callout>
      );
  } else if (failed && flow.errorCode === 'wait') {
    // A wait is not an error: the countdown is drawn, but a screen reader hears the length once, not every second.
    content = (
      <Callout tone="warn">
        <span aria-hidden="true">{failureText(flow, t, name, left)}</span>
        <span className="sr-only">{failureText(flow, t, name, flow.waitSeconds ?? 0)}</span>
      </Callout>
    );
  } else if (failed) {
    content = <Callout tone="error">{failureText(flow, t, name, left)}</Callout>;
  } else if (stepId === 'before') {
    content = (
      <div className="flex flex-col gap-3 text-sm">
        <p>{t('com_tenant_settings_linked_wa_before_what')}</p>
        <p>{t('com_tenant_settings_linked_wa_before_ready')}</p>
        {account.state === 'linked' && account.as ? (
          <Callout tone="warn">
            {t('com_tenant_settings_linked_wa_before_replace', { as: account.as })}
          </Callout>
        ) : null}
      </div>
    );
  } else if (stepId === 'link') {
    let way;
    if (flow?.status === 'qr' && flow.qr) {
      way = <QrView qr={flow.qr} onNew={() => restart()} />;
    } else if (flow?.status === 'code' && flow.pairingCode) {
      way = <PairingCode code={flow.pairingCode} />;
    } else if (method === 'code' && flow === null && !link.starting) {
      way = (
        <OneField
          field="phone"
          flow={flow}
          label={t('com_tenant_settings_linked_wa_phone_label')}
          help={phoneHelp}
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          action={t('com_tenant_settings_linked_wa_phone_send')}
          sending={link.starting}
          requestError={null}
          onSend={(phone) => launch('code', phone)}
        />
      );
    } else {
      way = <Waiting>{t('com_tenant_settings_linked_starting')}</Waiting>;
    }
    content = (
      <div className="flex flex-col gap-4">
        {way}
        <div>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 w-full sm:w-auto"
            // Not `disabled`: a disabled button drops the focus it holds, and the person is left on the page.
            aria-disabled={link.starting || undefined}
            onClick={switchWay}
          >
            {method === 'qr'
              ? t('com_tenant_settings_linked_wa_use_phone')
              : t('com_tenant_settings_linked_wa_use_qr')}
          </Button>
        </div>
      </div>
    );
  } else if (stepId === 'key') {
    content = keySaved ? (
      <Waiting>{t('com_tenant_settings_linked_key_starting')}</Waiting>
    ) : (
      <TelegramKey
        canSave={telegram.canSaveKey}
        saving={savingKey}
        error={keyError}
        onSave={saveKey}
      />
    );
  } else if (stepId === 'number') {
    content =
      fieldOf(flow) === 'phone' ? (
        <OneField
          field="phone"
          flow={flow}
          label={t('com_tenant_settings_linked_tg_number_label')}
          help={t('com_tenant_settings_linked_tg_number_help')}
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          action={t('com_tenant_settings_linked_tg_number_send')}
          sending={link.sending}
          requestError={link.inputError}
          onSend={sendInput('phone')}
        />
      ) : (
        <Waiting>{t('com_tenant_settings_linked_starting')}</Waiting>
      );
  } else if (stepId === 'code') {
    const via = flow?.codeVia ? CODE_VIA[flow.codeVia] : CODE_VIA.other;
    content =
      flow?.errorCode === 'code_expired' ? (
        <Callout tone="warn">
          <span className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <span className="min-w-0 flex-[1_1_12rem]">
              {t('com_tenant_settings_linked_err_code_expired')}
            </span>
            <Button type="button" variant="outline" className="min-h-11" onClick={() => restart()}>
              {t('com_tenant_settings_linked_tg_code_new')}
            </Button>
          </span>
        </Callout>
      ) : (
        <OneField
          field="code"
          flow={flow}
          label={t('com_tenant_settings_linked_tg_code_label')}
          help={t(via)}
          inputMode="numeric"
          autoComplete="one-time-code"
          action={t('com_tenant_settings_linked_tg_code_send')}
          sending={link.sending}
          requestError={link.inputError}
          onSend={sendInput('code')}
        />
      );
  } else if (stepId === 'password') {
    content = (
      <OneField
        field="password"
        flow={flow}
        label={t('com_tenant_settings_linked_tg_password_label')}
        help={t('com_tenant_settings_linked_tg_password_help')}
        type="password"
        autoComplete="current-password"
        action={t('com_tenant_settings_linked_tg_password_send')}
        sending={link.sending}
        requestError={link.inputError}
        onSend={sendInput('password')}
      />
    );
  } else {
    content = <CheckStep flow={flow} />;
  }

  const done = flow?.status === 'linked';
  const again = failed || broken;
  // A Telegram wait is honoured: the button comes back when the countdown ends.
  const waitingOut = failed && flow.errorCode === 'wait' && left > 0;
  const needsLink = whatsapp && stepId === 'before' && !failed && !broken;
  const footer = done ? (
    <Button type="button" className={SAVE} onClick={close}>
      {t('com_ui_accounts_finish')}
    </Button>
  ) : (
    <>
      <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={close}>
        {again ? t('com_ui_close') : t('com_ui_cancel')}
      </Button>
      {again ? (
        <Button
          type="button"
          className={SAVE}
          disabled={link.starting || waitingOut}
          onClick={() => {
            const replace = force || refusalCode(link.startError) === 'already_linked';
            setForce(replace);
            // A number is typed again, never kept to be sent a second time.
            if (whatsapp && method === 'code') link.leave();
            else restart(replace);
          }}
        >
          {whatsapp && method === 'code'
            ? t('com_tenant_settings_linked_wa_phone_again')
            : t('com_tenant_settings_linked_link_again')}
        </Button>
      ) : null}
      {needsLink ? (
        <Button
          type="button"
          className={SAVE}
          onClick={() => {
            setStarted(true);
            if (method === 'qr') launch('qr');
          }}
        >
          {t('com_tenant_settings_next')}
        </Button>
      ) : null}
    </>
  );

  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={t(
        account.state === 'linked' || account.state === 'expired'
          ? 'com_tenant_settings_linked_title_again'
          : 'com_tenant_settings_linked_title_link',
        { name },
      )}
      stepTitle={t(STEP_TITLE[stepId])}
      step={step}
      steps={steps.length}
      footer={footer}
    >
      <div aria-live="polite" className="flex flex-col gap-3">
        {content}
      </div>
    </StepDialog>
  );
}
