/**
 * TENANT-ONLY. One card of a plan's proposal: kept or dropped with its box, opened to its text, and, where it is the
 * person's to change, edited, moved and asked to be redone. A card that repeats an existing one asks which to do.
 */
import { useState } from 'react';
import type { CardDraft, CardView } from './cardView';
import { ChevronDown } from 'lucide-react';
import { useRecoilValue } from 'recoil';
import { Button, Checkbox, Input, RadioGroup, RadioGroupItem, Textarea } from '@librechat/client';
import type { PlanNode, PlanTreeData, PlanChoice, PlanEdit } from '~/hooks/usePlans';
import type { TranslationKeys } from '~/hooks';
import MarkdownLite from '~/components/Chat/Messages/Content/MarkdownLite';
import ChangeForm from './ChangeForm';
import PlanTag from './PlanTag';
import { formatDay } from '~/utils/format';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import store from '~/store';

const RELATIONS: Record<
  NonNullable<NonNullable<PlanNode['overlaps']>['relation']>,
  TranslationKeys
> = {
  same: 'com_ui_plan_tree_overlaps',
  touches: 'com_ui_plan_tree_touches',
  alike: 'com_ui_plan_tree_alike',
};

/** That the card on the board is closed already, with the day where the tracker said it. */
function ClosedOn({ closedAt, canceled }: { closedAt?: string; canceled?: boolean }) {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const date = closedAt == null ? '' : formatDay(closedAt, lang);
  if (canceled) {
    return <>{localize('com_ui_plan_tree_closed_undone', { date })}</>;
  }
  return <>{localize('com_ui_plan_tree_done_on', { date })}</>;
}

const CHOICES: [PlanChoice, TranslationKeys][] = [
  ['update', 'com_ui_plan_tree_choice_update'],
  ['link', 'com_ui_plan_tree_choice_link'],
  ['create', 'com_ui_plan_tree_choice_create'],
];

const labelClasses = 'text-text-secondary mb-1 block text-xs font-medium';
const touch = 'max-sm:min-h-11';
/** Once, when a press opens a field: a card drawn again elsewhere must not pull the cursor. */
const focusSoon = (id: string) => requestAnimationFrame(() => document.getElementById(id)?.focus());

export default function PlanTreeCard({
  base,
  card,
  tree,
  editable,
  askable,
  view,
  setView,
  mark,
  run,
  ask,
}: {
  /** Of the ids in the row, the same wherever the card is drawn. */
  base: string;
  card: PlanNode;
  tree: PlanTreeData;
  editable: boolean;
  /** Whether the voice may still be asked to redo it. */
  askable: boolean;
  view: CardView;
  setView: (change: Partial<CardView>) => void;
  mark: 'new' | 'changed' | null;
  /** One change of the person's: true when it was taken. */
  run: (edit: PlanEdit) => Promise<boolean>;
  /** Asks the voice to redo this card. */
  ask: (text: string) => Promise<boolean>;
}) {
  const localize = useLocalize();
  const { open } = view;
  const after = card.after
    .map((id) => tree.cards.find((each) => each.id === id)?.title)
    .filter(Boolean);
  const { overlaps } = card;
  const filed = tree.filing?.cards[card.id];
  const updated = tree.filing?.updated[card.id];
  return (
    <li className="border-border-light flex items-start gap-1 border-t py-1 pr-3 pl-1 first:border-t-0">
      {editable ? (
        <label className="flex size-11 shrink-0 cursor-pointer items-center justify-center">
          <Checkbox
            id={`${base}-keep`}
            checked={card.dropped !== true}
            aria-label={localize('com_ui_plan_tree_keep', { 0: card.title })}
            onCheckedChange={(checked) =>
              void run({ op: 'drop', card: card.id, dropped: checked !== true })
            }
          />
        </label>
      ) : (
        <span className="w-2 shrink-0" />
      )}
      <div className="min-w-0 flex-1">
        <button
          type="button"
          id={`${base}-title`}
          aria-expanded={open}
          onClick={() => setView({ open: !open })}
          className="focus-visible:ring-ring-primary flex min-h-11 w-full items-center gap-2 rounded-md text-left focus-visible:ring-2 focus-visible:outline-none"
        >
          <span
            className={cn(
              'min-w-0 flex-1 text-sm wrap-anywhere',
              card.dropped === true ? 'text-text-secondary line-through' : 'text-text-primary',
            )}
          >
            {card.title}
          </span>
          {card.estimate != null && (
            <span className="text-text-secondary shrink-0 text-xs tabular-nums">
              {localize('com_ui_plan_tree_points', { 0: String(card.estimate) })}
            </span>
          )}
          <ChevronDown
            aria-hidden="true"
            className={cn(
              'text-text-secondary size-4 shrink-0 motion-safe:transition-transform',
              open && 'rotate-180',
            )}
          />
        </button>
        {(mark != null || after.length > 0 || card.created != null || updated != null) && (
          <p className="text-text-secondary flex flex-wrap items-center gap-x-2 gap-y-1 pb-1 text-xs wrap-anywhere">
            {mark != null && <PlanTag mark={mark} />}
            {card.created != null && <FiledKey url={filed?.url}>{card.created}</FiledKey>}
            {updated != null && updated.missing !== true && updated.key !== '' && (
              <FiledKey url={updated.url}>
                {localize('com_ui_plan_filing_updated_card', { 0: updated.key })}
              </FiledKey>
            )}
            {after.length > 0 && (
              <span>{localize('com_ui_plan_tree_after', { 0: after.join(', ') })}</span>
            )}
          </p>
        )}
        {card.uncompared === true && (
          <p className="text-text-secondary pb-1 text-xs">
            {localize('com_ui_plan_tree_uncompared')}
          </p>
        )}
        {overlaps?.private === true && (
          <p className="text-text-secondary pb-1 text-xs">{localize('com_ui_plan_tree_exists')}</p>
        )}
        {overlaps != null && overlaps.private !== true && (
          <div className="pb-1 text-xs">
            <p className="text-text-secondary wrap-anywhere">
              {localize(RELATIONS[overlaps.relation ?? 'same'])}{' '}
              <a
                href={overlaps.url}
                target="_blank"
                rel="noreferrer"
                className="text-text-primary focus-visible:ring-ring-primary rounded-sm underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
              >
                {overlaps.id} {overlaps.title}
              </a>
              {(overlaps.closedAt != null || overlaps.canceled === true) && (
                <span className="font-medium">
                  {' · '}
                  <ClosedOn closedAt={overlaps.closedAt} canceled={overlaps.canceled} />
                </span>
              )}
              {!editable &&
                overlaps.writable !== false &&
                ` · ${localize(CHOICES.find(([choice]) => choice === overlaps.choice)![1])}`}
            </p>
            {overlaps.why != null && (
              <p className="text-text-secondary wrap-anywhere">{overlaps.why}</p>
            )}
            {editable && overlaps.writable === false && (
              <p className="text-text-secondary wrap-anywhere">
                {localize('com_ui_plan_tree_elsewhere')}
              </p>
            )}
            {editable && overlaps.writable !== false && (
              <RadioGroup
                value={overlaps.choice}
                onValueChange={(choice) =>
                  void run({ op: 'choice', card: card.id, choice: choice as PlanChoice })
                }
                aria-label={localize('com_ui_plan_tree_choice', { 0: overlaps.id })}
                className="flex flex-wrap"
              >
                {CHOICES.map(([choice, label]) => (
                  <label
                    key={choice}
                    htmlFor={`${base}-${choice}`}
                    className="text-text-primary mr-4 flex min-h-11 cursor-pointer items-center gap-2 text-sm sm:min-h-8"
                  >
                    <RadioGroupItem id={`${base}-${choice}`} value={choice} />
                    {localize(label)}
                  </label>
                ))}
              </RadioGroup>
            )}
          </div>
        )}
        {open && (
          <CardDetail
            card={card}
            tree={tree}
            editable={editable}
            askable={askable}
            view={view}
            setView={setView}
            base={base}
            run={run}
            ask={ask}
          />
        )}
      </div>
    </li>
  );
}

/** What a card became on the tracker, opening it there where its address is known. */
function FiledKey({ url, children }: { url?: string; children: React.ReactNode }) {
  if (url == null) {
    return <span className="font-medium">{children}</span>;
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="text-text-primary focus-visible:ring-ring-primary rounded-sm font-medium underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
    >
      {children}
    </a>
  );
}

function CardDetail({
  card,
  tree,
  editable,
  askable,
  view,
  setView,
  base,
  run,
  ask,
}: {
  card: PlanNode;
  tree: PlanTreeData;
  editable: boolean;
  askable: boolean;
  view: CardView;
  setView: (change: Partial<CardView>) => void;
  base: string;
  run: (edit: PlanEdit) => Promise<boolean>;
  ask: (text: string) => Promise<boolean>;
}) {
  const localize = useLocalize();
  const { panel } = view;
  const group = tree.cards.filter((each) => each.milestone === card.milestone);
  const at = group.findIndex((each) => each.id === card.id);

  /* The row is drawn again elsewhere: the keyboard stays on what moved it, or on the card where that is gone. */
  const move = async (milestone: string | null, before: string | null, ...from: string[]) => {
    if (await run({ op: 'move', card: card.id, milestone, before })) {
      requestAnimationFrame(() =>
        [...from, `${base}-title`]
          .map((id) => document.getElementById(id))
          .find((node) => node != null && !node.matches(':disabled'))
          ?.focus(),
      );
    }
  };
  const startEdit = () => {
    const from = {
      title: card.title,
      body: card.body ?? '',
      estimate: card.estimate == null ? '' : String(card.estimate),
    };
    setView({ panel: 'edit', from, draft: from });
    focusSoon(`${base}-edit-title`);
  };

  if (editable && panel === 'edit' && view.from != null && view.draft != null) {
    return (
      <EditForm
        card={card}
        base={base}
        from={view.from}
        draft={view.draft}
        setDraft={(draft) => setView({ draft })}
        run={run}
        close={() => {
          setView({ panel: null });
          focusSoon(`${base}-title`);
        }}
      />
    );
  }
  return (
    <div className="space-y-2 pb-2">
      {card.body != null && card.body !== '' && (
        <div className="markdown prose light text-text-primary max-w-none wrap-anywhere [--markdown-font-size:0.875rem]">
          <MarkdownLite content={card.body} codeExecution={false} />
        </div>
      )}
      {editable && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            id={`${base}-edit`}
            type="button"
            variant="outline"
            size="sm"
            className={touch}
            /* Its text is read when the card is first shown with it. */
            disabled={card.body === undefined}
            onClick={startEdit}
          >
            {localize('com_ui_plan_tree_edit')}
          </Button>
          <Button
            id={`${base}-up`}
            type="button"
            variant="outline"
            size="sm"
            className={touch}
            disabled={at <= 0}
            onClick={() =>
              void move(card.milestone, group[at - 1].id, `${base}-up`, `${base}-down`)
            }
          >
            {localize('com_ui_plan_tree_up')}
          </Button>
          <Button
            id={`${base}-down`}
            type="button"
            variant="outline"
            size="sm"
            className={touch}
            disabled={at >= group.length - 1}
            onClick={() =>
              void move(card.milestone, group[at + 2]?.id ?? null, `${base}-down`, `${base}-up`)
            }
          >
            {localize('com_ui_plan_tree_down')}
          </Button>
          {tree.milestones.length > 0 && (
            <label className="text-text-secondary flex min-w-0 items-center gap-2 text-xs">
              {localize('com_ui_plan_tree_milestone')}
              <select
                id={`${base}-milestone`}
                value={card.milestone ?? ''}
                onChange={(event) =>
                  void move(event.target.value || null, null, `${base}-milestone`)
                }
                /* Room on the right for the arrow the app draws, and a long name ends in an ellipsis before it. */
                className="border-border-medium bg-surface-primary text-text-primary focus-visible:ring-ring-primary h-11 max-w-64 min-w-0 truncate rounded-lg border pr-9 pl-2 text-sm focus-visible:ring-2 focus-visible:outline-none sm:h-8"
              >
                <option value="">{localize('com_ui_plan_tree_no_milestone')}</option>
                {tree.milestones.map((milestone) => (
                  <option key={milestone.id} value={milestone.id}>
                    {milestone.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          {askable && (
            <Button
              id={`${base}-ask-open`}
              type="button"
              variant="ghost"
              size="sm"
              className={touch}
              aria-expanded={panel === 'ask'}
              onClick={() => {
                setView({ panel: panel === 'ask' ? null : 'ask' });
                focusSoon(`${base}-ask`);
              }}
            >
              {localize('com_ui_plan_tree_ask_card')}
            </Button>
          )}
        </div>
      )}
      {askable && panel === 'ask' && (
        <ChangeForm
          id={`${base}-ask`}
          text={view.words}
          onText={(words) => setView({ words })}
          send={ask}
          close={() => setView({ panel: null, words: '' })}
        />
      )}
    </div>
  );
}

function EditForm({
  card,
  base,
  from,
  draft,
  setDraft,
  run,
  close,
}: {
  card: PlanNode;
  base: string;
  /** As it was opened: only what the person changed is sent, so that a redo meanwhile keeps the rest. */
  from: CardDraft;
  /** Held by the tree, so that a card drawn again elsewhere keeps what was typed. */
  draft: CardDraft;
  setDraft: (draft: CardDraft) => void;
  run: (edit: PlanEdit) => Promise<boolean>;
  close: () => void;
}) {
  const localize = useLocalize();
  const [busy, setBusy] = useState(false);
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    const edit: PlanEdit = {
      op: 'card',
      card: card.id,
      ...(draft.title !== from.title && { title: draft.title }),
      ...(draft.body !== from.body && { body: draft.body }),
      ...(draft.estimate !== from.estimate && {
        estimate: draft.estimate === '' ? null : Number(draft.estimate),
      }),
    };
    if (Object.keys(edit).length === 2) {
      close();
      return;
    }
    setBusy(true);
    if (await run(edit)) {
      close();
      return;
    }
    setBusy(false);
  };
  return (
    <form onSubmit={save} className="space-y-2 pb-2">
      <div>
        <label htmlFor={`${base}-edit-title`} className={labelClasses}>
          {localize('com_ui_plan_tree_title')}
        </label>
        <Input
          id={`${base}-edit-title`}
          required
          maxLength={200}
          value={draft.title}
          onChange={(event) => setDraft({ ...draft, title: event.target.value })}
        />
      </div>
      <div>
        <label htmlFor={`${base}-edit-body`} className={labelClasses}>
          {localize('com_ui_plan_tree_body')}
        </label>
        <Textarea
          id={`${base}-edit-body`}
          rows={6}
          maxLength={4000}
          className="max-h-[40vh] resize-y"
          value={draft.body}
          onChange={(event) => setDraft({ ...draft, body: event.target.value })}
        />
      </div>
      <div className="w-28">
        <label htmlFor={`${base}-edit-estimate`} className={labelClasses}>
          {localize('com_ui_plan_tree_estimate')}
        </label>
        <Input
          id={`${base}-edit-estimate`}
          type="number"
          inputMode="numeric"
          min={0}
          max={100}
          step={1}
          value={draft.estimate}
          onChange={(event) => setDraft({ ...draft, estimate: event.target.value })}
        />
      </div>
      <div className="flex gap-2">
        <Button type="submit" variant="submit" size="sm" className={touch} disabled={busy}>
          {localize('com_ui_save')}
        </Button>
        <Button type="button" variant="outline" size="sm" className={touch} onClick={close}>
          {localize('com_ui_cancel')}
        </Button>
      </div>
    </form>
  );
}
