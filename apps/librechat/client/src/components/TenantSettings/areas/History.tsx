import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { History as HistoryIcon, Undo2 } from 'lucide-react';
import { Button, EmptyState, StatusBadge } from '@librechat/client';
import { Loading } from '~/components/Loading';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn, formatWhen } from '~/utils';
import { AreaIntro, Block, Callout, ENTER, StepDialog } from '../ui';
import { RowMenu } from '../RowMenu';
import { LOOK } from '~/components/Status/vocabulary';
import { readableName } from '../labels';
import { problemText, useSettingsAudit, useSettingsHistory, useUndo } from '../useTenantSettings';
import type { AuditEntry, HistoryEntry } from '../types';
import type { AreaProps } from './types';

const ACTIONS = [
  'change',
  'undo',
  'credential.set',
  'credential.remove',
  'apply',
  'read',
  'browser.create',
  'browser.import',
  'connector.test',
  'model.test',
  'sign_in.reverted',
];
const OUTCOMES = ['ok', 'denied', 'refused', 'failed'];

/** An audit entry's action or outcome in words; a code this page does not know is shown as it is rather than guessed at. */
export const auditWord = (kind: 'action' | 'outcome', code: string): string | null =>
  (kind === 'action' ? ACTIONS : OUTCOMES).includes(code)
    ? `com_tenant_settings_audit_${kind}_${code.replace('.', '_')}`
    : null;

/** How many changes the ledger draws before "Show older changes". */
const PAGE = 40;

// One grid for the header and every row: when, what, who, and the control at the row's end. On a phone a row is two lines.
const COLUMNS = 'md:grid-cols-[8.5rem_minmax(0,1fr)_8.5rem_4.5rem]';
const ROW = cn(
  'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 border-b border-border-light px-3 py-2 last:border-b-0 md:gap-x-4',
  COLUMNS,
);
const LEDGER = 'overflow-hidden rounded-lg border border-border-light';

/** Whether a change was made outside Settings (a hand edit, or a commit of the files that is not a Settings change): it is labelled as such. */
const SETTINGS_KINDS = ['change', 'undo', 'import', 'access', 'code-keys'];
const madeByHand = (entry: HistoryEntry) => !SETTINGS_KINDS.includes(entry.kind);

/** Undoing a change is asked in a dialog that names it; nothing is undone from the menu itself. */
function UndoDialog({
  subject,
  onNo,
  onYes,
}: {
  subject: string;
  onNo: () => void;
  onYes: () => void;
}) {
  const localize = useLocalize();
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) onNo();
      }}
      title={localize('com_tenant_settings_undo_heading')}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onNo}>
            {localize('com_ui_cancel')}
          </Button>
          <Button type="button" variant="destructive" className="min-h-11" onClick={onYes}>
            {localize('com_tenant_settings_undo_confirm')}
          </Button>
        </>
      }
    >
      <p className="text-sm">{localize('com_tenant_settings_undo_ask', { subject })}</p>
    </StepDialog>
  );
}

/**
 * The column titles above a ledger, from the tablet width up. The last column, a control or a result, is right-aligned like its cells, and
 * named for screen readers only unless `lastVisible`.
 */
function LedgerHead({
  labels,
  lastVisible,
}: {
  labels: [string, string, string, string];
  lastVisible?: boolean;
}) {
  return (
    <div
      role="row"
      className={cn(
        'border-border-light bg-surface-secondary text-text-secondary hidden border-b px-3 py-2 text-xs font-medium md:grid md:gap-x-4',
        COLUMNS,
      )}
    >
      {labels.map((label, i) => (
        <span
          key={label}
          role="columnheader"
          className={cn(i === 3 && (lastVisible ? 'text-right' : 'sr-only'))}
        >
          {label}
        </span>
      ))}
    </div>
  );
}

function HistoryRow({
  entry,
  canUndo,
  onAsk,
  language,
}: {
  entry: HistoryEntry;
  canUndo: boolean;
  onAsk: (subject: string) => void;
  language: string;
}) {
  const localize = useLocalize();
  const byHand = madeByHand(entry);
  // A hand edit Settings recorded is named in the reader's language, whatever language the service wrote it in.
  const subject =
    entry.kind === 'snapshot'
      ? localize('com_tenant_settings_history_hand_subject')
      : (entry.words?.[language.toLowerCase().startsWith('it') ? 'it' : 'en'] ?? entry.subject);
  const who = byHand
    ? localize('com_tenant_settings_history_by_hand')
    : entry.author.name || entry.author.email;
  const undoable =
    canUndo && !entry.undone && !['snapshot', 'access', 'code-keys'].includes(entry.kind);
  return (
    <div role="row" className={ROW}>
      <div role="cell" className="col-start-1 row-start-1 min-w-0 md:col-start-2">
        <p
          title={subject}
          className={cn(
            'line-clamp-2 text-sm font-medium break-words',
            entry.undone && 'text-text-secondary',
          )}
        >
          {subject}
        </p>
        {entry.details ? (
          <p className="text-text-secondary line-clamp-1 text-xs break-words" title={entry.details}>
            {entry.details}
          </p>
        ) : null}
      </div>
      <div
        role="presentation"
        className="text-text-secondary col-start-1 row-start-2 flex min-w-0 gap-2 text-xs md:contents"
      >
        <span role="cell" className="shrink-0 md:col-start-1 md:row-start-1 md:text-sm">
          {formatWhen(entry.at, language)}
        </span>
        <span
          role="cell"
          className={cn(
            'min-w-0 truncate md:col-start-3 md:row-start-1 md:text-sm',
            byHand && 'italic',
          )}
          title={who}
        >
          {who}
        </span>
      </div>
      <div
        role="cell"
        className="col-start-2 row-span-2 row-start-1 justify-self-end md:col-start-4 md:row-span-1"
      >
        {entry.undone ? (
          <StatusBadge
            tone={LOOK.stopped.tone}
            icon={LOOK.stopped.icon}
            label={localize('com_tenant_settings_undone')}
          />
        ) : null}
        {undoable ? (
          <RowMenu
            subject={subject}
            items={[
              {
                id: 'undo',
                icon: Undo2,
                label: localize('com_tenant_settings_undo_label', { subject }),
                destructive: true,
                onSelect: () => onAsk(subject),
              },
            ]}
          />
        ) : null}
      </div>
    </div>
  );
}

function AuditRow({
  entry,
  word,
  language,
}: {
  entry: AuditEntry;
  word: (kind: 'action' | 'outcome', code: string) => string;
  language: string;
}) {
  // Only a target a person can read is shown: a key by its name in words, a browser or a host as it is. A change's target is a
  // version id, and a job's is an id: neither means anything to the reader.
  let named = '';
  if (entry.target && entry.action.startsWith('credential.')) named = readableName(entry.target);
  else if (
    entry.target &&
    (entry.action.startsWith('browser.') ||
      entry.action === 'connector.test' ||
      entry.action === 'model.test')
  ) {
    named = entry.target;
  }
  const ok = entry.outcome === 'ok';
  return (
    <div role="row" className={cn(ROW, 'py-1.5')}>
      <div role="cell" className="col-start-1 row-start-1 min-w-0 text-sm md:col-start-2">
        {word('action', entry.action)}
        {named ? <span className="text-text-secondary">{` ${named}`}</span> : null}
      </div>
      <div
        role="presentation"
        className="text-text-secondary col-start-1 row-start-2 flex min-w-0 gap-2 text-xs md:contents"
      >
        <span role="cell" className="shrink-0 md:col-start-1 md:row-start-1 md:text-sm">
          {formatWhen(entry.at, language)}
        </span>
        <span
          role="cell"
          className="min-w-0 truncate md:col-start-3 md:row-start-1 md:text-sm"
          title={entry.actor?.email ?? undefined}
        >
          {entry.actor?.email ?? '-'}
        </span>
      </div>
      <div
        role="cell"
        className={cn(
          'col-start-2 row-span-2 row-start-1 justify-self-end text-xs font-medium md:col-start-4 md:row-span-1',
          ok ? 'text-text-secondary' : 'text-status-error',
        )}
      >
        {word('outcome', entry.outcome)}
      </div>
    </div>
  );
}

export default function History(p: AreaProps) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const history = useSettingsHistory(true);
  const audit = useSettingsAudit(true);
  const undo = useUndo();
  const [confirm, setConfirm] = useState<{ id: string; subject: string } | null>(null);
  const [shown, setShown] = useState(PAGE);
  const word = (kind: 'action' | 'outcome', code: string) => {
    const key = auditWord(kind, code);
    return key ? localize(key as TranslationKeys) : code;
  };
  const entries = history.data?.entries ?? [];
  const chainHelp = (): string | undefined => {
    const chain = audit.data?.chain;
    if (!chain) {
      return undefined;
    }
    return chain.ok
      ? localize('com_tenant_settings_chain_ok')
      : localize('com_tenant_settings_chain_broken', { count: chain.brokenAt ?? 0 });
  };
  const columns: [string, string, string, string] = [
    localize('com_tenant_settings_history_col_when'),
    localize('com_tenant_settings_history_col_what'),
    localize('com_tenant_settings_history_col_who'),
    localize('com_tenant_settings_history_col_action'),
  ];

  return (
    <div className={ENTER}>
      <AreaIntro
        title={localize('com_tenant_settings_area_history')}
        text={localize('com_tenant_settings_history_intro')}
      />
      {history.isLoading ? <Loading label={localize('com_tenant_settings_loading')} /> : null}
      {!history.isLoading && entries.length === 0 ? (
        <EmptyState
          icon={HistoryIcon}
          title={localize('com_tenant_settings_history_empty')}
          description={localize('com_tenant_settings_history_empty_text')}
        />
      ) : null}
      {!history.isLoading && entries.length > 0 ? (
        <>
          <div
            role="table"
            aria-label={localize('com_tenant_settings_area_history')}
            className={LEDGER}
          >
            <LedgerHead labels={columns} />
            <div role="rowgroup">
              {entries.slice(0, shown).map((e) => (
                <HistoryRow
                  key={e.id}
                  entry={e}
                  canUndo={p.canWrite}
                  language={i18n.language}
                  onAsk={(subject) => setConfirm({ id: e.id, subject })}
                />
              ))}
            </div>
          </div>
          {entries.length > shown ? (
            <Button
              variant="outline"
              className="mt-3 min-h-11"
              onClick={() => setShown(shown + PAGE)}
            >
              {localize('com_tenant_settings_history_more')}
            </Button>
          ) : null}
        </>
      ) : null}
      {confirm ? (
        <UndoDialog
          subject={confirm.subject}
          onNo={() => setConfirm(null)}
          onYes={() => {
            const { id } = confirm;
            setConfirm(null);
            undo.mutate({ commit: id }, { onSuccess: (r) => r.job && p.onJob(r.job.id) });
          }}
        />
      ) : null}
      {undo.error ? (
        <Callout tone="error" className="mt-3">
          {problemText(undo.error)}
        </Callout>
      ) : null}
      <Block title={localize('com_tenant_settings_activity')} help={chainHelp()}>
        <div role="table" aria-label={localize('com_tenant_settings_activity')} className={LEDGER}>
          <LedgerHead
            labels={[
              columns[0],
              localize('com_tenant_settings_history_col_activity'),
              columns[2],
              localize('com_tenant_settings_history_col_result'),
            ]}
            lastVisible
          />
          <div role="rowgroup">
            {(audit.data?.entries ?? []).map((a) => (
              <AuditRow key={a.seq} entry={a} word={word} language={i18n.language} />
            ))}
          </div>
        </div>
      </Block>
    </div>
  );
}
