/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Agents of a person's own").
 *
 * The sheet of an agent of one's own, filled in by hand on one page: look, name, how it answers, model, instructions and
 * tools, with one button that saves. Nothing is chosen for the person on a new sheet. What is typed is kept for this tab
 * until it is saved or discarded, so a refusal or a reload loses nothing; a refusal of the head is said next to its field.
 */
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { useRecoilValue } from 'recoil';
import * as Ariakit from '@ariakit/react';
import { useNavigate } from 'react-router-dom';
import { MoreHorizontal, RotateCcw, UserRound } from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button, Dropdown, DropdownPopup, Input, Textarea } from '@librechat/client';
import type { MenuItemProps } from '@librechat/client';
import type {
  AgentFields,
  AgentRefusal,
  OwnAgent,
  VeraAnswerStyle,
  VeraChange,
} from '~/data-provider';
import type { CharacterId, FaceStyle } from '~/components/Face/ids';
import type { FaceLook } from '~/components/Face/look';
import type { SheetError, SheetField } from './sheetWords';
import type { KeptSheet } from './sheetStorage';
import type { TranslationKeys } from '~/hooks';
import { labelForRef, selectedRefOf } from '~/components/Chat/Input/ModelChoice/modelChoice';
import { useModelGroups } from '~/components/Chat/Input/ModelChoice/useModelChoice';
import {
  saveOwnAgent,
  OWN_AGENTS_KEY,
  refreshOwnAgents,
  useAgentOptionsQuery,
} from '~/data-provider';
import { keepSheet, keptSheet, stillAsked } from './sheetStorage';
import { useLiveAnnouncer } from '~/Providers';
import { CHARACTER_IDS } from '~/components/Face/ids';
import { styleOf } from '~/components/Face/look';
import { LIMITS, refusalOf } from './sheetWords';
import { Face, useFaceConfig } from '~/components/Face';
import { initialsOf } from '~/components/Logo';
import { ownVoiceId } from '~/utils/ownAgents';
import VeraLookSection from './VeraLookSection';
import { useLocalize } from '~/hooks';
import AgentTools from './AgentTools';
import { cn } from '~/utils';
import store from '~/store';

export const EMPTY_FIELDS: AgentFields = {
  name: '',
  look: {},
  answer: {},
  instructions: '',
  model: null,
  connectors: [],
};

export const fieldsOf = ({
  name,
  look,
  answer,
  instructions,
  model,
  connectors,
}: AgentFields): AgentFields => ({
  name,
  look,
  answer,
  instructions,
  model,
  connectors,
});

/** Whether two sheets say the same, whatever the order their keys were written in. */
const sameFields = (one: AgentFields, other: AgentFields): boolean => {
  const sorted = (fields: AgentFields) =>
    JSON.stringify(fields, (_key, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
        : value,
    );
  return sorted(one) === sorted(other);
};

/** A few faces of each kind; all of them on request. */
const FACES: { few: readonly CharacterId[]; all: readonly CharacterId[] } = {
  few: ['rossella', 'teo', 'mei', 'fox', 'robot'],
  all: CHARACTER_IDS,
};

/** The value of a choice not made: stored as nothing. */
const AUTO = 'auto';

const ANSWERS: ReadonlyArray<{
  key: keyof VeraAnswerStyle;
  label: TranslationKeys;
  auto: TranslationKeys;
  values: ReadonlyArray<[string, TranslationKeys]>;
}> = [
  {
    key: 'length',
    label: 'com_vera_answer_length',
    auto: 'com_own_agents_length_auto',
    values: [
      ['brief', 'com_vera_answer_brief'],
      ['full', 'com_vera_answer_full'],
    ],
  },
  {
    key: 'tone',
    label: 'com_vera_answer_tone',
    auto: 'com_own_agents_tone_auto',
    values: [
      ['warm', 'com_vera_answer_warm'],
      ['direct', 'com_vera_answer_direct'],
    ],
  },
  {
    key: 'address',
    label: 'com_vera_answer_address',
    auto: 'com_own_agents_address_auto',
    values: [
      ['informal', 'com_vera_answer_informal'],
      ['formal', 'com_vera_answer_formal'],
    ],
  },
];

/** One row of the sheet: its name, then what is chosen; one under the other on a phone. */
function Row({
  label,
  labelId,
  htmlFor,
  children,
}: {
  label: string;
  labelId?: string;
  htmlFor?: string;
  children: ReactNode;
}) {
  const Name = htmlFor ? 'label' : 'span';
  return (
    <div className="grid grid-cols-1 gap-1.5 py-3 sm:grid-cols-[8rem_minmax(0,1fr)] sm:gap-4">
      <Name id={labelId} htmlFor={htmlFor} className="text-sm font-medium sm:pt-3">
        {label}
      </Name>
      <div className="flex min-w-0 flex-col gap-1.5">{children}</div>
    </div>
  );
}

function ErrorLine({ id, text }: { id: string; text: string | undefined }) {
  return text ? (
    <p id={id} role="alert" className="text-text-destructive text-sm">
      {text}
    </p>
  ) : null;
}

export default function AgentSheet({
  storageKey,
  initial,
  agent,
  notCopied,
  justSaved,
  menuItems = [],
  menuRef,
}: {
  storageKey: string;
  /** What the sheet starts from: an empty one, a copy, or the agent as saved. */
  initial: AgentFields;
  /** The saved agent being changed; none for a new one. */
  agent?: OwnAgent;
  /** Services a copy was made without, by name. */
  notCopied?: string[];
  /** The agent was saved a moment ago, on the sheet that made it. */
  justSaved?: { dropped: string[] };
  /** What the header's menu offers beside undoing the changes: a saved agent's copy and end. */
  menuItems?: MenuItemProps[];
  menuRef?: RefObject<HTMLButtonElement>;
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const client = useQueryClient();
  const ids = useId();
  const lang = useRecoilValue(store.lang);
  const form = useRef<HTMLFormElement>(null);
  const faceConfig = useFaceConfig();
  const faceStyle: FaceStyle = styleOf(faceConfig ?? {});
  const options = useAgentOptionsQuery();
  const { choices, groups } = useModelGroups();
  const limits = options.data?.limits ?? LIMITS;

  const { announcePolite } = useLiveAnnouncer();
  const version = agent?.updatedAt ?? '';
  const [sheet, setSheet] = useState<KeptSheet>(
    () => keptSheet(storageKey) ?? { version, base: initial, values: initial, notCopied },
  );
  const [error, setError] = useState<SheetError | null>(null);
  const [saved, setSaved] = useState(justSaved ?? null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [peeking, setPeeking] = useState(false);
  const { values } = sheet;
  const dirty = !sameFields(values, sheet.base);
  /* Saved elsewhere since this sheet was made of it: with words of their own, the person chooses; without, it follows. */
  const newer = version > sheet.version;
  const stale = newer && dirty && !sameFields(values, initial);
  if (newer && !stale) {
    setSheet({ version, base: initial, values: initial });
  }
  const shown = stale && peeking ? initial : values;

  useEffect(() => {
    if (dirty) {
      keepSheet(storageKey, sheet);
    } else {
      sessionStorage.removeItem(storageKey);
    }
  }, [sheet, dirty, storageKey]);

  /* A new agent's sheet takes the focus to its heading once saved: the button that made it is gone. */
  useEffect(() => {
    if (justSaved) {
      form.current?.querySelector<HTMLElement>('[data-sheet-heading]')?.focus();
    }
  }, [justSaved]);

  const change = (patch: Partial<AgentFields>, field?: SheetField) => {
    setSheet((current) => ({
      ...current,
      values: { ...current.values, ...patch },
      ...(patch.connectors &&
        current.prepared && { prepared: stillAsked(current.prepared, patch.connectors) }),
    }));
    setSaved(null);
    if (field && error?.field === field) {
      setError(null);
    }
  };

  const save = useMutation(
    (from: string) => saveOwnAgent(agent && { id: agent.id, version: from }, values),
    {
      onSuccess: async ({ agent: written }) => {
        sessionStorage.removeItem(storageKey);
        if (agent) {
          const fields = fieldsOf(written);
          setSheet({ version: written.updatedAt, base: fields, values: fields });
        }
        await refreshOwnAgents(client);
      },
      /* Nothing is awaited here: the sheet unlocks at once, and the refusal's field can take the focus. */
      onError: (failure: { response?: { data?: AgentRefusal } }, from: string) => {
        const refusal = failure.response?.data ?? {};
        /* Deleted elsewhere: the words are kept as they are, for the page to offer them as a new agent. */
        if (refusal.code === 'not_found') {
          keepSheet(storageKey, sheet);
        }
        /* A save may have landed and failed after: the list says what there is. */
        const read = refreshOwnAgents(client);
        if (refusal.code !== 'agent_changed') {
          setError(refusalOf(refusal, limits));
          return;
        }
        /* Said by the sheet itself once it reads the newer version; where none arrives, the save is said to have failed. */
        void read.then(() => {
          const now = client
            .getQueryData<{ agents: OwnAgent[] }>(OWN_AGENTS_KEY)
            ?.agents.find((each) => each.id === agent?.id);
          if (!now || now.updatedAt <= from) {
            setError(refusalOf(refusal, limits));
          }
        });
      },
    },
  );

  useEffect(() => {
    /* A locked field takes no focus: it waits for the sheet to unlock. */
    if (!error || save.isLoading) {
      return;
    }
    const field = form.current?.querySelector<HTMLElement>(`[data-field="${error.field}"]`);
    field?.focus({ preventScroll: true });
    /* In the middle, clear of the header that stays in sight; the save button is that header's. */
    if (error.field !== 'save') {
      field?.scrollIntoView?.({ block: 'center' });
    }
  }, [error, save.isLoading]);

  /** Saves over the agent as it was at `from`. */
  const publish = (from: string) => {
    if (save.isLoading) {
      return;
    }
    if (values.name.trim() === '') {
      setError(refusalOf({ code: 'name_required' }));
      return;
    }
    setError(null);
    setPeeking(false);
    announcePolite({ message: localize('com_own_agents_saving'), isStatus: true });
    save.mutate(from, {
      onSuccess: ({ agent: written, dropped }) => {
        /* Named as the person knows them: the options still hold a service that was just dropped. */
        const names = dropped.map(
          (server) =>
            options.data?.connectors.find((each) => each.server === server)?.label ??
            agent?.lost?.find((each) => each.server === server)?.label ??
            server,
        );
        announcePolite({ message: localize('com_own_agents_saved'), isStatus: true });
        if (agent) {
          setSaved({ dropped: names });
          form.current?.querySelector<HTMLElement>('[data-sheet-heading]')?.focus();
          return;
        }
        navigate(`/agents/${ownVoiceId(written.id)}`, {
          replace: true,
          state: { saved: { id: written.id, dropped: names } },
        });
      },
    });
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!stale) {
      publish(sheet.version);
    }
  };

  const errorText = (field: SheetField) =>
    error?.field === field ? localize(error.text, { max: error.max ?? 0 }) : undefined;
  const invalid = (field: SheetField) =>
    error?.field === field
      ? { 'aria-invalid': true, 'aria-describedby': `${ids}-${field}-error` }
      : {};

  const look = shown.look as Partial<FaceLook>;
  const changeLook = (next: VeraChange) => {
    if (next.part !== 'look' || !('key' in next)) {
      return;
    }
    const worn: Record<string, unknown> = { ...shown.look, [next.key]: next.value };
    if (next.value === null) {
      delete worn[next.key];
    }
    change({ look: worn as AgentFields['look'] }, 'look');
  };

  const selectedRef = selectedRefOf(choices, shown.model);
  const modelOptions = [
    { value: AUTO, label: localize('com_own_agents_model_auto') },
    ...groups.flatMap((group) =>
      group.models.map((model) => ({
        value: model.ref,
        label: groups.length > 1 ? `${model.label} · ${group.label}` : model.label,
      })),
    ),
    /* A model they may no longer pick is named as it is until they choose another. */
    ...(shown.model != null && selectedRef == null
      ? [
          {
            value: shown.model,
            label: localize('com_own_agents_model_gone', {
              model: labelForRef(choices, shown.model),
            }),
          },
        ]
      : []),
  ];

  const lost = Object.fromEntries((agent?.lost ?? []).map((each) => [each.server, each]));
  const name = shown.name.trim();
  let submitLabel: TranslationKeys = agent ? 'com_ui_save' : 'com_own_agents_create';
  if (save.isLoading) {
    submitLabel = 'com_own_agents_saving';
  } else if (sheet.gone) {
    submitLabel = 'com_own_agents_save_as_new';
  }
  const menu: MenuItemProps[] = [
    ...menuItems,
    ...(dirty
      ? [
          {
            id: 'discard',
            label: localize('com_own_agents_discard'),
            icon: <RotateCcw aria-hidden="true" />,
            onClick: () => {
              /* Back to what the sheet started from, or to the agent as it is now. */
              setSheet((current) =>
                agent
                  ? { version, base: initial, values: initial }
                  : { ...current, values: current.base, prepared: undefined },
              );
              setError(null);
            },
          },
        ]
      : []),
  ];

  return (
    <form
      ref={form}
      noValidate
      onSubmit={submit}
      className="flex flex-col"
      data-testid="own-agent-sheet"
      aria-labelledby={`${ids}-title`}
    >
      <div className="border-border-medium bg-presentation sticky top-0 z-10 -mx-4 flex flex-wrap items-center gap-3 border-b px-4 py-3 md:-mx-6 md:px-6">
        {faceConfig && look.character ? (
          <Face still look={look as FaceLook} faceStyle={faceStyle} className="size-12 shrink-0" />
        ) : (
          <span
            aria-hidden="true"
            className="bg-surface-tertiary text-text-secondary flex size-12 shrink-0 items-center justify-center rounded-full text-sm font-semibold"
          >
            {name ? initialsOf(name) : <UserRound className="size-5" />}
          </span>
        )}
        <div className="min-w-0 flex-1">
          {agent || name ? (
            <p className="text-text-secondary text-xs">
              {localize(agent ? 'com_ui_edit' : 'com_own_agents_new')}
            </p>
          ) : null}
          <h2
            id={`${ids}-title`}
            data-sheet-heading=""
            tabIndex={-1}
            className="truncate text-xl font-semibold tracking-tight"
          >
            {name || localize('com_own_agents_new')}
          </h2>
        </div>
        {/* On a phone a saved agent's two buttons take a line of their own, so its name keeps the first. */}
        <div
          className={cn(
            'flex items-center gap-2',
            agent && 'max-sm:order-last max-sm:w-full max-sm:*:flex-1',
          )}
        >
          {agent ? (
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={save.isLoading}
              onClick={() => navigate(`/c/new?spec=${ownVoiceId(agent.id)}`)}
            >
              {localize('com_own_agents_talk')}
            </Button>
          ) : null}
          <Button
            type="submit"
            className="min-h-11"
            data-field="save"
            disabled={save.isLoading || stale}
          >
            {localize(submitLabel)}
          </Button>
        </div>
        {menu.length > 0 ? (
          <DropdownPopup
            portal
            menuId={`${ids}-menu`}
            focusLoop
            unmountOnHide
            isOpen={menuOpen}
            setIsOpen={setMenuOpen}
            items={menu}
            trigger={
              <Ariakit.MenuButton
                ref={menuRef}
                disabled={save.isLoading}
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-11 shrink-0"
                    aria-label={localize('com_ui_more_options')}
                  />
                }
              >
                <MoreHorizontal aria-hidden="true" className="size-5" />
              </Ariakit.MenuButton>
            }
          />
        ) : null}
        {errorText('save') ? (
          <p role="alert" className="text-text-destructive w-full text-sm">
            {errorText('save')}
          </p>
        ) : null}
      </div>

      {stale ? (
        <div
          role="alert"
          className="border-border-medium mt-4 flex flex-wrap items-center gap-3 rounded-lg border px-4 py-3"
        >
          <p className="min-w-0 flex-1 basis-60 text-sm">{localize('com_own_agents_changed')}</p>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            aria-pressed={peeking}
            onClick={() => setPeeking((on) => !on)}
          >
            {localize(peeking ? 'com_own_agents_show_mine' : 'com_own_agents_show_new')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={save.isLoading}
            onClick={() => publish(version)}
          >
            {localize('com_own_agents_save_over')}
          </Button>
        </div>
      ) : null}
      {sheet.gone ? (
        <p role="alert" className="text-status-warning mt-4 text-sm">
          {localize('com_own_agents_deleted_elsewhere')}
        </p>
      ) : null}
      {saved ? (
        <div className="border-border-medium mt-4 rounded-lg border px-4 py-3">
          <p className="text-sm font-medium">{localize('com_own_agents_saved')}</p>
          {saved.dropped.length > 0 ? (
            <p className="text-status-warning text-sm">
              {localize('com_own_agents_dropped', { services: saved.dropped.join(', ') })}
            </p>
          ) : null}
        </div>
      ) : null}
      {sheet.prepared ? (
        <p className="text-text-secondary mt-4 text-sm">
          {localize(
            sheet.prepared.failed ? 'com_own_agents_prepare_failed' : 'com_own_agents_prepared',
          )}
        </p>
      ) : null}
      {sheet.notCopied && sheet.notCopied.length > 0 ? (
        <p className="text-status-warning mt-4 text-sm">
          {localize('com_own_agents_not_copied', { services: sheet.notCopied.join(', ') })}
        </p>
      ) : null}

      {/* While saving, and while the newer version is looked at, nothing is typed that the sheet would not keep. */}
      <fieldset
        disabled={save.isLoading || (stale && peeking)}
        className="m-0 min-w-0 border-0 p-0"
      >
        <div className="divide-border-medium mt-2 divide-y">
          {faceConfig ? (
            <Row label={localize('com_vera_look_title')} labelId={`${ids}-look`}>
              <div data-field="look" tabIndex={-1}>
                <VeraLookSection
                  look={look}
                  own={shown.look}
                  starting={{}}
                  faceStyle={faceStyle}
                  onChange={changeLook}
                  onSettle={() => undefined}
                  labelledBy={`${ids}-look`}
                  reset={false}
                  characters={FACES}
                  startingLabel="com_own_agents_look_own"
                  strip
                />
              </div>
              <ErrorLine id={`${ids}-look-error`} text={errorText('look')} />
            </Row>
          ) : null}

          <Row label={localize('com_own_agents_name')} htmlFor={`${ids}-name`}>
            <Input
              id={`${ids}-name`}
              data-field="name"
              value={shown.name}
              maxLength={limits.name}
              autoComplete="off"
              required
              className="min-h-11"
              onChange={(event) => change({ name: event.target.value }, 'name')}
              {...invalid('name')}
            />
            <ErrorLine id={`${ids}-name-error`} text={errorText('name')} />
          </Row>

          <Row label={localize('com_own_agents_answers')} labelId={`${ids}-answer`}>
            <div
              role="group"
              aria-labelledby={`${ids}-answer`}
              data-field="answer"
              tabIndex={-1}
              className="flex flex-wrap gap-2"
            >
              {ANSWERS.filter(
                /* English has one "you": the choice between two is asked only where the language has both. */
                (row) => row.key !== 'address' || !lang.startsWith('en'),
              ).map((row) => (
                <Dropdown
                  key={row.key}
                  value={shown.answer[row.key] ?? AUTO}
                  onChange={(value) => {
                    const answer: Record<string, string> = { ...shown.answer, [row.key]: value };
                    if (value === AUTO) {
                      delete answer[row.key];
                    }
                    change({ answer: answer as AgentFields['answer'] }, 'answer');
                  }}
                  options={[
                    { value: AUTO, label: localize(row.auto) },
                    ...row.values.map(([value, label]) => ({ value, label: localize(label) })),
                  ]}
                  ariaLabel={localize(row.label)}
                  triggerClassName="min-h-11"
                  testId={`agent-answer-${row.key}`}
                />
              ))}
            </div>
            <ErrorLine id={`${ids}-answer-error`} text={errorText('answer')} />
          </Row>

          <Row label={localize('com_own_agents_model')} labelId={`${ids}-model`}>
            <div data-field="model" tabIndex={-1} className="w-fit max-w-full">
              <Dropdown
                value={selectedRef ?? shown.model ?? AUTO}
                onChange={(value) => change({ model: value === AUTO ? null : value }, 'model')}
                options={modelOptions}
                ariaLabel={localize('com_own_agents_model')}
                aria-invalid={error?.field === 'model'}
                aria-describedby={error?.field === 'model' ? `${ids}-model-error` : undefined}
                triggerClassName="min-h-11 min-w-48"
                testId="agent-model"
              />
            </div>
            <ErrorLine id={`${ids}-model-error`} text={errorText('model')} />
          </Row>

          <Row label={localize('com_own_agents_instructions')} htmlFor={`${ids}-instructions`}>
            <Textarea
              id={`${ids}-instructions`}
              data-field="instructions"
              value={shown.instructions}
              maxLength={limits.instructions}
              rows={6}
              placeholder={localize('com_own_agents_instructions_hint')}
              className="resize-y"
              onChange={(event) => change({ instructions: event.target.value }, 'instructions')}
              {...invalid('instructions')}
            />
            {shown.instructions.length >= limits.instructions * 0.9 ? (
              <p className="text-text-secondary text-right text-xs">
                {`${shown.instructions.length} / ${limits.instructions}`}
              </p>
            ) : null}
            <ErrorLine id={`${ids}-instructions-error`} text={errorText('instructions')} />
          </Row>
        </div>

        <div className="border-border-medium border-t pt-4">
          <AgentTools
            options={options.data?.connectors}
            failed={options.isError}
            onRetry={() => void options.refetch()}
            chosen={shown.connectors}
            asked={sheet.prepared?.asked}
            lost={lost}
            onChange={(connectors) => change({ connectors }, 'tools')}
            error={errorText('tools')}
          />
        </div>
      </fieldset>
    </form>
  );
}
