import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { ChevronDown, CircleSlash, LogIn, Pencil, RefreshCw, UserRound } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Button, StatusBadge } from '@librechat/client';
import { InlineMark } from '~/components/Loading';
import type { StatusTone } from '@librechat/client';
import { LOOK } from '~/components/Status/vocabulary';
import { Logo } from '~/components/Logo';
import { useLocalize } from '~/hooks';
import {
  connectorLogo,
  hostOf,
  isDatabaseConnector,
  isMessagingAccount,
  serverTitle,
  voiceLabel,
} from '../labels';
import { useHostedCheck } from './hostedCheck';
import { cn, formatWhen } from '~/utils';
import { ENTER } from '../ui';
import { Cell, GridRow } from '../models/Grid';
import { RowMenu } from '../RowMenu';
import type { RowMenuItem } from '../RowMenu';
import type { KeyStatus } from './ops';
import { rowState } from './rowState';
import { SIGN_IN_FIX, SignInBadge, ownSignIn } from './signInState';
import type { RowState } from './rowState';
import { KIND_TITLE, LINKED_LOOK, LINKED_STATE_TEXT, rowView } from '../linked/ops';
import type { Account, TelegramApp } from '../linked/ops';
import { TEST_CODES, TestOutcome, useConnectorTest } from './TestResult';
import type { ConnectorCheckRecord } from '../types';
import type { TranslationKeys } from '~/hooks';

/** What the key of a connector says: saved or missing is a state; the others say how access works, with no state to tell. */
const KEY_LOOK: Record<KeyStatus, { tone: StatusTone; icon: LucideIcon }> = {
  set: LOOK.done,
  unset: LOOK.attention,
  none: { tone: 'neutral', icon: CircleSlash },
  person: { tone: 'neutral', icon: UserRound },
  account: { tone: 'neutral', icon: LogIn },
};

const CHIP_TEXT = {
  set: 'com_tenant_settings_connectors_status_set',
  unset: 'com_tenant_settings_connectors_status_unset',
  none: 'com_tenant_settings_connectors_status_none',
  person: 'com_tenant_settings_connectors_status_person',
  account: 'com_tenant_settings_gw_chip',
} as const;

/** A WhatsApp or Telegram account's state, read from the linked accounts service instead of a connection test. */
const LINKED_NOTE = {
  blocked: 'com_tenant_settings_linked_note_blocked',
  starting: 'com_tenant_settings_linked_note_starting',
  'not-running': 'com_tenant_settings_linked_note_not_running',
} as const;

const STATE_TEXT: Record<RowState, TranslationKeys> = {
  working: 'com_tenant_settings_cw_state_working',
  sign_in: 'com_tenant_settings_cw_state_sign_in',
  key: 'com_tenant_settings_cw_state_key',
  failing: 'com_tenant_settings_cw_state_failing',
  unchecked: 'com_tenant_settings_cw_state_unchecked',
};

/** What a connector's last check says: colour, icon and words together. */
const STATE_LOOK: Record<RowState, { tone: StatusTone; icon: LucideIcon }> = {
  working: LOOK.done,
  sign_in: LOOK.attention,
  key: LOOK.attention,
  failing: LOOK.failed,
  unchecked: LOOK.unknown,
};

/** The words of a failed check: its code's sentence, else the reason the service gave, else that none was given. */
export function failureOf(localize: ReturnType<typeof useLocalize>, check: ConnectorCheckRecord) {
  const codeText =
    check.code && TEST_CODES[check.code] ? localize(TEST_CODES[check.code], { status: '' }) : '';
  return codeText || check.reason || localize('com_tenant_settings_cw_state_failing_unknown');
}

type Props = {
  server: Record<string, any>;
  lang: string;
  status: KeyStatus;
  /** The voices (as configured) that use it. */
  voices: Array<Record<string, any>>;
  /** Holds `settings.write`: the connection test is a call the service makes on the person's behalf. */
  canTest: boolean;
  /** The last check the service kept for it: the row's state and the date of that check. */
  check?: ConnectorCheckRecord;
  /** Set while its server, outside the installation, has not answered a sync: the agents keep its tools. */
  outage?: { since: string; refused?: boolean };
  /** Reopens the wizard at its Check step: offered for an OAuth connector nobody has signed in to. Absent when the person has no wizard. */
  onFinish?: () => void;
  /**
   * Set for the person's own WhatsApp or Telegram account: its state is the linked accounts service's (`account`, absent while the list is
   * read), the row offers Link or Link again in place of the connection test, and `onLink` opens the dialog that does it.
   */
  messaging?: {
    account: Account | undefined;
    telegram: TelegramApp | undefined;
    onLink: () => void;
  };
  /** A Google account of the installation is checked by the head as the person: the catalog's read call, when it is known. */
  headCheck?: { tool?: string; arguments?: Record<string, unknown> };
  /** The edit panel, drawn when the row is open. */
  children: (close: () => void) => ReactNode;
};

/**
 * One connector the person added: its name, where it lives, whether its key is saved (or that each person signs in themselves) and
 * who uses it, with a test of the connection and an edit panel under it. The test says how many tools answered or what failed.
 */
export function ConnectorRow({
  server,
  lang,
  status,
  voices,
  canTest,
  check,
  outage,
  onFinish,
  headCheck,
  messaging,
  children,
}: Props) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const panel = useId();
  const linkedKind = messaging && isMessagingAccount(server) ? messaging : undefined;
  const title = linkedKind
    ? KIND_TITLE[server.hosted?.kind === 'openwa' ? 'whatsapp' : 'telegram']
    : serverTitle(server, lang);
  const serviceTest = useConnectorTest(String(server.name));
  const accountTest = useHostedCheck(String(server.name), headCheck);
  const account = status === 'account';
  const linked = linkedKind?.account;
  const linkedView =
    linked && linkedKind?.telegram ? rowView(linked, linkedKind.telegram) : undefined;
  // A PostgreSQL connector runs in the head and holds its connection there: the head checks it as the person, like a Google account.
  const database = isDatabaseConnector(server);
  const test = account || database ? accountTest : serviceTest;
  let detail = hostOf(server);
  if (database) detail = localize('com_tenant_settings_pg_row_kind');
  else if (account) detail = String(server.hosted?.email ?? '');
  else if (linkedKind) detail = linked?.as ?? '';
  // Each person signs in to an OAuth connector themselves: there is nothing the service could test on their behalf.
  const testable = status !== 'person' && !linkedKind;
  const state = rowState(status, check);
  // A connection the person signs in to says it with the sign-in vocabulary (Connected, Not connected, Expired, Wrong account) and offers what fixes it.
  const signInState = linkedKind ? null : ownSignIn(status, check);
  const failure = check && !check.ok ? failureOf(localize, check) : null;
  const names = voices.map((voice) => voiceLabel(voice, lang)).join(', ');
  // The voices that use it, on the Connections page too: a connector of one's own is given to the voices its owner picked.
  let usedBy: ReactNode = names;
  if (voices.length === 0) {
    usedBy = (
      <span className="text-text-secondary">
        {localize('com_tenant_settings_connectors_used_by_none')}
      </span>
    );
  }
  let toolsText = localize('com_tenant_settings_cw_row_tools_unknown');
  if (linked && linked.tools.length > 0) {
    toolsText = localize('com_tenant_settings_cw_row_tools', { count: linked.tools.length });
  } else if (check?.tools !== undefined) {
    toolsText = check.asks
      ? localize('com_tenant_settings_cw_row_tools_asks', { count: check.tools, asks: check.asks })
      : localize('com_tenant_settings_cw_row_tools', { count: check.tools });
  }
  /**
   * The row's one main action, neutral: signing in or linking when the connector needs it, the editor when it does not. What is left (a check, the editor
   * beside a sign-in) is in the three-dot menu.
   */
  const signIn =
    (signInState !== null
      ? signInState !== 'connected'
      : state === 'sign_in' || (account && state !== 'working')) && onFinish !== undefined;
  let fix: { text: TranslationKeys; label: TranslationKeys } | null = null;
  // A connector of theirs nobody has signed in to yet keeps its Finish; a lapsed or wrong sign-in is fixed by signing in again.
  const finishing = signInState === 'not-connected' && !account;
  if (signInState && signInState !== 'connected' && !finishing) fix = SIGN_IN_FIX[signInState];
  else if (account) {
    fix = {
      text: 'com_tenant_settings_gw_row_signin',
      label: 'com_tenant_settings_gw_row_signin_label',
    };
  }
  const editLabel = localize('com_tenant_settings_connectors_edit');
  const toggleEdit = () => setOpen(!open);
  let mainAction: ReactNode;
  if (signIn) {
    mainAction = (
      <Button
        type="button"
        className="min-h-11"
        aria-label={
          fix
            ? localize(fix.label, { name: title })
            : localize('com_tenant_settings_cw_finish_label', { name: title })
        }
        onClick={onFinish}
      >
        {fix ? localize(fix.text) : localize('com_tenant_settings_cw_finish_row')}
      </Button>
    );
  } else if (linkedKind) {
    mainAction = (
      <Button
        type="button"
        className="min-h-11"
        disabled={!linkedView?.enabled}
        aria-label={localize(
          linkedView?.button === 'link-again'
            ? 'com_tenant_settings_linked_link_again_label'
            : 'com_tenant_settings_linked_link_label',
          { name: title },
        )}
        onClick={linkedKind.onLink}
      >
        {linkedView?.button === 'link-again'
          ? localize('com_tenant_settings_linked_link_again')
          : localize('com_tenant_settings_linked_link')}
      </Button>
    );
  } else {
    mainAction = (
      <Button
        type="button"
        variant="outline"
        className="min-h-11 gap-1.5"
        aria-expanded={open}
        aria-controls={panel}
        aria-label={localize('com_tenant_settings_connectors_edit_label', { name: title })}
        onClick={toggleEdit}
      >
        {editLabel}
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'motion-safe:duration-motion-fast h-4 w-4 motion-safe:transition-transform',
            open && 'rotate-180',
          )}
        />
      </Button>
    );
  }
  const menu: RowMenuItem[] = [
    ...(testable
      ? [
          {
            id: 'test',
            icon: RefreshCw,
            label: test.busy
              ? localize('com_tenant_settings_connectors_test_busy')
              : localize('com_tenant_settings_connectors_test'),
            disabled: !canTest || test.busy,
            onSelect: test.run,
          },
        ]
      : []),
    ...(signIn || linkedKind
      ? [{ id: 'edit', icon: Pencil, label: editLabel, onSelect: toggleEdit }]
      : []),
  ];

  return (
    <GridRow
      columns="connectors"
      testId={`connector-${server.name}`}
      state={state}
      className={ENTER}
      panelId={panel}
      panel={open ? <div className={ENTER}>{children(() => setOpen(false))}</div> : undefined}
    >
      <Cell>
        <div className="flex min-w-0 items-start gap-3">
          <Logo logo={connectorLogo(server)} name={title} hue={String(server.name)} />
          <div className="min-w-0 flex-1">
            <span className="block text-sm font-semibold break-words">{title}</span>
            {/* An address or an email on one line, cut with an ellipsis and whole on hover: broken mid-word it read as two values. */}
            <p className="text-text-secondary truncate text-xs" title={detail}>
              {detail}
            </p>
            {linkedKind ? null : (
              <StatusBadge
                className="mt-1"
                {...KEY_LOOK[status]}
                label={
                  database && (status === 'set' || status === 'unset')
                    ? localize(
                        status === 'set'
                          ? 'com_tenant_settings_pg_chip_set'
                          : 'com_tenant_settings_pg_chip_unset',
                      )
                    : localize(CHIP_TEXT[status])
                }
              />
            )}
          </div>
        </div>
      </Cell>
      <Cell label={localize('com_tenant_settings_cw_col_state')}>
        {linkedKind ? (
          <div
            data-testid={`connector-state-${server.name}`}
            data-state={linked?.state ?? 'unchecked'}
          >
            {linked ? (
              <StatusBadge
                {...LINKED_LOOK[linked.state]}
                label={
                  linked.state === 'linked' && linked.as
                    ? localize('com_tenant_settings_linked_state_linked_as', { as: linked.as })
                    : localize(LINKED_STATE_TEXT[linked.state])
                }
              />
            ) : (
              <span className="text-text-secondary text-sm">
                {localize('com_tenant_settings_cw_state_unchecked')}
              </span>
            )}
            {linkedView?.note ? (
              <p className="text-text-secondary mt-0.5 text-xs break-words">
                {localize(LINKED_NOTE[linkedView.note])}
              </p>
            ) : null}
          </div>
        ) : (
          <p
            data-testid={`connector-state-${server.name}`}
            data-state={state}
            className="flex flex-wrap items-center gap-x-1.5 text-sm"
          >
            {signInState ? (
              <SignInBadge state={signInState} testId={`connector-signin-${server.name}`} />
            ) : (
              <StatusBadge {...STATE_LOOK[state]} label={localize(STATE_TEXT[state])} />
            )}
            {test.busy ? (
              <span className="text-text-secondary inline-flex items-center gap-1.5 text-xs">
                <InlineMark />
                {localize('com_tenant_settings_connectors_test_busy')}
              </span>
            ) : null}
            {check ? (
              <span className="text-text-secondary text-xs">
                {localize('com_tenant_settings_cw_state_when', {
                  when: formatWhen(check.at, lang),
                })}
              </span>
            ) : null}
            {signInState === 'wrong-account' && account && server.hosted?.email ? (
              <span className="text-text-secondary basis-full text-xs break-words">
                {localize('com_tenant_settings_gw_code_wrong_account', {
                  email: String(server.hosted.email),
                })}
              </span>
            ) : null}
            {outage ? (
              <span className="text-text-secondary basis-full text-xs break-words">
                {outage.refused
                  ? localize('com_tenant_settings_cw_state_refused')
                  : localize('com_tenant_settings_cw_state_no_answer', {
                      when: formatWhen(outage.since, lang),
                    })}
              </span>
            ) : null}
            {state === 'failing' && !signInState && failure ? (
              <span className="text-text-secondary basis-full text-xs break-words">{failure}</span>
            ) : null}
          </p>
        )}
      </Cell>
      <Cell label={localize('com_tenant_settings_cw_col_tools')} className="text-sm tabular-nums">
        {toolsText}
      </Cell>
      <Cell label={localize('com_tenant_settings_cw_col_used')} className="text-sm break-words">
        {usedBy}
      </Cell>
      <Cell actions layout="row">
        {mainAction}
        <RowMenu subject={title} testId={`connector-menu-${server.name}`} items={menu} />
      </Cell>
      {test.verdict ? (
        <div role="cell" className="md:col-span-full">
          <TestOutcome
            verdict={test.verdict}
            failKey="com_tenant_settings_connectors_test_fail_saved"
          />
        </div>
      ) : null}
    </GridRow>
  );
}
