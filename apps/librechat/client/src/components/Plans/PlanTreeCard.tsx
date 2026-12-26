/**
 * TENANT-ONLY. One card of a plan's proposal: kept or dropped with its box, opened to its text, and, where it is the
 * person's to change, edited, moved and asked to be redone. A card that repeats an existing one asks which to do.
 */
import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button, Checkbox, Input, RadioGroup, RadioGroupItem, Textarea } from '@librechat/client';
import type { PlanNode, PlanTreeData, PlanChoice, PlanEdit } from '~/hooks/usePlans';
import type { TranslationKeys } from '~/hooks';
import MarkdownLite from '~/components/Chat/Messages/Content/MarkdownLite';
import ChangeForm from './ChangeForm';
import PlanTag from './PlanTag';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const CHOICES: [PlanChoice, TranslationKeys][] = [
  ['update', 'com_ui_plan_tree_choice_update'],
  ['link', 'com_ui_plan_tree_choice_link'],
  ['create', 'com_ui_plan_tree_choice_create'],
];

const labelClasses = 'text-text-secondary mb-1 block text-xs font-medium';
const touch = 'max-sm:min-h-11';
/** The same function at every draw, so that it focuses when the field appears and not after. */
const focusOnce = (node: HTMLElement | null) => node?.focus();

export default function PlanTreeCard({
  card,
  tree,
  editable,
  mark,
  run,
  ask,
}: {
  card: PlanNode;
  tree: PlanTreeData;
  editable: boolean;
  mark: 'new' | 'changed' | null;
  /** One change of the person's: true when it was taken. */
  run: (edit: PlanEdit) => Promise<boolean>;
  /** Asks the voice to redo this card. */
  ask: (text: string) => Promise<boolean>;
}) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const after = card.after
    .map((id) => tree.cards.find((each) => each.id === id)?.title)
    .filter(Boolean);
  const { overlaps } = card;
  const base = `plan-card-${card.id}`;
  return (
    <li className="border-border-light flex items-start gap-1 border-t py-1 pr-3 pl-1 first:border-t-0">
      {editable ? (
        <label className="flex size-11 shrink-0 cursor-pointer items-center justify-center">
          <Checkbox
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
          onClick={() => setOpen(!open)}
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
        {(mark != null || after.length > 0 || card.created != null) && (
          <p className="text-text-secondary flex flex-wrap items-center gap-x-2 gap-y-1 pb-1 text-xs wrap-anywhere">
            {mark != null && <PlanTag mark={mark} />}
            {card.created != null && <span className="font-medium">{card.created}</span>}
            {after.length > 0 && (
              <span>{localize('com_ui_plan_tree_after', { 0: after.join(', ') })}</span>
            )}
          </p>
        )}
        {overlaps != null && (
          <div className="pb-1 text-xs">
            <p className="text-text-secondary wrap-anywhere">
              {localize('com_ui_plan_tree_overlaps')}{' '}
              <a
                href={overlaps.url}
                target="_blank"
                rel="noreferrer"
                className="text-text-primary focus-visible:ring-ring-primary rounded-sm underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
              >
                {overlaps.id} {overlaps.title}
              </a>
              {!editable &&
                ` · ${localize(CHOICES.find(([choice]) => choice === overlaps.choice)![1])}`}
            </p>
            {editable && (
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
          <CardDetail card={card} tree={tree} editable={editable} base={base} run={run} ask={ask} />
        )}
      </div>
    </li>
  );
}

function CardDetail({
  card,
  tree,
  editable,
  base,
  run,
  ask,
}: {
  card: PlanNode;
  tree: PlanTreeData;
  editable: boolean;
  base: string;
  run: (edit: PlanEdit) => Promise<boolean>;
  ask: (text: string) => Promise<boolean>;
}) {
  const localize = useLocalize();
  const [panel, setPanel] = useState<'edit' | 'ask' | null>(null);
  const group = tree.cards.filter((each) => each.milestone === card.milestone);
  const at = group.findIndex((each) => each.id === card.id);

  /* The row is drawn again elsewhere: the keyboard stays on what moved it, or beside it where that has no further to go. */
  const move = async (milestone: string | null, before: string | null, ...from: string[]) => {
    if (await run({ op: 'move', card: card.id, milestone, before })) {
      requestAnimationFrame(() =>
        from
          .map((id) => document.getElementById(id))
          .find((node) => node != null && !node.matches(':disabled'))
          ?.focus(),
      );
    }
  };

  if (panel === 'edit') {
    return <EditForm card={card} base={base} run={run} close={() => setPanel(null)} />;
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
            type="button"
            variant="outline"
            size="sm"
            className={touch}
            onClick={() => setPanel('edit')}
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
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={touch}
            aria-expanded={panel === 'ask'}
            onClick={() => setPanel(panel === 'ask' ? null : 'ask')}
          >
            {localize('com_ui_plan_tree_ask_card')}
          </Button>
        </div>
      )}
      {panel === 'ask' && <ChangeForm send={ask} close={() => setPanel(null)} />}
    </div>
  );
}

function EditForm({
  card,
  base,
  run,
  close,
}: {
  card: PlanNode;
  base: string;
  run: (edit: PlanEdit) => Promise<boolean>;
  close: () => void;
}) {
  const localize = useLocalize();
  /* As it was opened: only what the person changed is sent, so that a redo meanwhile keeps the rest. */
  const [from] = useState({
    title: card.title,
    body: card.body ?? '',
    estimate: card.estimate == null ? '' : String(card.estimate),
  });
  const [draft, setDraft] = useState(from);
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
          /* Opened by a press: the card's words are what comes next. */
          ref={focusOnce}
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
