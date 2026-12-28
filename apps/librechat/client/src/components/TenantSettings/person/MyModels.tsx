/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * "Your models" of a person's own Impostazioni: every kind of work, the model it runs on now and who pays, Automatic unless they
 * changed it. A row opens to change one job's model among those they may use; a job that stopped or is paused says why under its row.
 * Everything comes from the Settings service's answer for this person (`useMyModels`), the same the job itself is given.
 */
import { Fragment, useId, useState } from 'react';
import { useRecoilValue } from 'recoil';
import { useSearchParams } from 'react-router-dom';
import { humanizeModelId } from 'librechat-data-provider';
import { Check, Lock, Pause, TriangleAlert } from 'lucide-react';
import { Button } from '@librechat/client';
import type { LucideIcon } from 'lucide-react';
import InitiativeSwitch from '~/components/Nav/SettingsTabs/Account/InitiativeSwitch';
import { useGetStartupConfig, useInitiativeQuery } from '~/data-provider';
import useClockFormat from '~/hooks/useClockFormat';
import { formatTime, formatWhen } from '~/utils/format';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { AreaIntro, AreaLoading, Callout, ENTER } from '../ui';
import type { Service } from '../models/kinds';
import { Cell, Grid, GridRow } from '../models/Grid';
import { useMyModels, useSetMyModel } from './useMyModels';
import type { MyJob, MyModel, MyModelsAnswer } from './useMyModels';
import store from '~/store';
import { cn } from '~/utils';

/** The plans' brands, which no language translates. */
const BRAND: Record<Service, string> = { claude: 'Claude', codex: 'ChatGPT' };

const GROUPS: MyJob['group'][] = ['answer', 'behind', 'alone'];

/** What each job does, in the person's words; a voice's job and one added later say what the service says of it. */
const HELP: Partial<Record<string, TranslationKeys>> = {
  titles: 'com_settings_models_help_titles',
  quickPrompts: 'com_settings_models_help_quick_prompts',
  summaries: 'com_settings_models_help_summaries',
  writing: 'com_settings_models_help_writing',
  secondRead: 'com_settings_models_help_second_read',
  agentDraft: 'com_settings_models_help_agent_draft',
  research: 'com_settings_models_help_research',
  initiative: 'com_settings_models_help_initiative',
  skills: 'com_settings_models_help_skills',
  memory: 'com_settings_models_help_memory',
  schedules: 'com_settings_models_help_schedules',
  browser: 'com_settings_models_help_browser',
  reading: 'com_settings_models_help_reading',
};

/** Why the model the person chose is not the one the job runs on. */
const REFUSED: Partial<Record<string, TranslationKeys>> = {
  gone: 'com_settings_models_refused_gone',
  not_held: 'com_settings_models_refused_not_held',
  account_unavailable: 'com_settings_models_refused_account',
  proxy_unreachable: 'com_settings_models_refused_proxy',
  cannot: 'com_settings_models_refused_cannot',
  same_model: 'com_settings_models_refused_same_model',
};

const TIER: Record<MyModel['tier'], TranslationKeys> = {
  strong: 'com_settings_models_tier_strong',
  middle: 'com_settings_models_tier_middle',
  small: 'com_settings_models_tier_small',
};

const labelOf = (model: MyModel) =>
  model.label === model.id ? humanizeModelId(model.id) : model.label;

/** One sentence under a row, with its glyph: the words say the state, the colour and the glyph only repeat it. */
function Note({ icon: Icon, tone, text }: { icon: LucideIcon; tone: string; text: string }) {
  return (
    <p className="text-text-primary flex items-start gap-2 text-sm">
      <Icon aria-hidden="true" className={cn('mt-0.5 h-4 w-4 shrink-0', tone)} />
      <span className="min-w-0">{text}</span>
    </p>
  );
}

function useStoppedText() {
  const localize = useLocalize();
  return (job: MyJob): string => {
    const { reason, service } = job.stopped ?? {};
    if (reason === 'no_model') {
      return localize('com_settings_models_stopped_no_model');
    }
    if (reason === 'no_capable_model') {
      return localize('com_settings_models_stopped_no_capable');
    }
    if (reason === 'proxy_unreachable') {
      return localize('com_settings_models_stopped_proxy');
    }
    if (reason === 'account_unavailable' && service != null) {
      return localize(
        job.chosen != null
          ? 'com_settings_models_stopped_account_chosen'
          : 'com_settings_models_stopped_account',
        { plan: BRAND[service] },
      );
    }
    return localize('com_settings_models_stopped_unknown');
  };
}

function usePausedText() {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const hour12 = useClockFormat();
  return (resetsAt: string | null, model: MyModel): string => {
    const plan = model.service != null ? BRAND[model.service] : model.providerLabel;
    const at = resetsAt == null ? null : new Date(resetsAt);
    if (at == null || Number.isNaN(at.getTime())) {
      return localize('com_settings_models_paused', { plan });
    }
    return at.toDateString() === new Date().toDateString()
      ? localize('com_settings_models_paused_today', {
          plan,
          time: formatTime(at, lang, { hour12 }),
        })
      : localize('com_settings_models_paused_until', {
          plan,
          time: formatWhen(at, lang, { hour12 }),
        });
  };
}

/** The models of one job: Automatic first, then every one the person may use, each with its plan and what it costs them. */
function Picker({
  job,
  data,
  name,
  saving,
  onSave,
  onCancel,
}: {
  job: MyJob;
  data: MyModelsAnswer;
  name: string;
  saving: boolean;
  onSave: (ref: string | null) => void;
  onCancel: () => void;
}) {
  const localize = useLocalize();
  const group = useId();
  const [picked, setPicked] = useState<string | null>(job.chosen);

  const automatic = (): string => {
    if (job.automatic != null) {
      return localize('com_settings_models_automatic_named', {
        model: labelOf(data.models[job.automatic]),
      });
    }
    if (job.follows === 'voice') {
      return localize('com_settings_models_automatic_voice');
    }
    if (job.follows === 'conversation') {
      return localize('com_settings_models_automatic_conversation');
    }
    return localize('com_settings_models_automatic');
  };

  const describe = (model: MyModel): string =>
    [
      model.service != null
        ? localize('com_settings_models_on_plan', { plan: BRAND[model.service] })
        : localize('com_settings_models_on_key', { key: model.providerLabel }),
      localize(TIER[model.tier]),
      data.chatProvider != null && model.providerId !== data.chatProvider
        ? localize('com_settings_models_second_provider')
        : null,
    ]
      .filter((part) => part != null)
      .join(' ');

  const option = (ref: string | null, title: string, text: string) => (
    <label
      key={ref ?? 'automatic'}
      className="hover:bg-surface-hover has-[:checked]:bg-surface-tertiary flex min-h-11 cursor-pointer items-start gap-3 rounded-lg px-3 py-2"
    >
      <input
        type="radio"
        name={group}
        className="accent-text-primary mt-1 h-4 w-4 shrink-0"
        checked={picked === ref}
        onChange={() => setPicked(ref)}
      />
      <span className="min-w-0">
        <span className="block text-sm font-medium break-words">{title}</span>
        <span className="text-text-secondary block text-xs">{text}</span>
      </span>
    </label>
  );

  return (
    <fieldset className={cn('flex flex-col gap-2', ENTER)}>
      <legend className="sr-only">{localize('com_settings_models_picker', { name })}</legend>
      <div className="flex flex-col gap-1">
        {option(null, automatic(), localize('com_settings_models_automatic_help'))}
        {job.options.map((ref) =>
          option(ref, labelOf(data.models[ref]), describe(data.models[ref])),
        )}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {job.chosen != null ? (
          <Button
            type="button"
            variant="link"
            className="min-h-11 sm:mr-auto"
            disabled={saving}
            onClick={() => onSave(null)}
          >
            {localize('com_settings_models_back')}
          </Button>
        ) : null}
        <Button type="button" variant="outline" className="min-h-11" onClick={onCancel}>
          {localize('com_ui_cancel')}
        </Button>
        <Button
          type="button"
          variant="submit"
          className="min-h-11"
          disabled={saving || picked === job.chosen}
          onClick={() => onSave(picked)}
        >
          {localize('com_settings_models_use')}
        </Button>
      </div>
    </fieldset>
  );
}

function Row({
  job,
  data,
  name,
  open,
  onToggle,
  onClose,
}: {
  job: MyJob;
  data: MyModelsAnswer;
  name: string;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const panelId = useId();
  const set = useSetMyModel();
  const stoppedText = useStoppedText();
  const pausedText = usePausedText();
  const model = job.ref != null ? data.models[job.ref] : undefined;
  const stopped = job.stopped != null;
  const backToAutomatic = set.isSuccess && set.variables?.ref === null && !open;

  let modelText = localize('com_settings_models_none');
  if (model) {
    modelText = labelOf(model);
  } else if (job.follows === 'conversation') {
    modelText = localize('com_tenant_settings_jobs_conversation');
  } else if (job.follows === 'voice') {
    modelText = localize('com_tenant_settings_jobs_voice');
  }

  let payer = localize('com_settings_models_pays_follows');
  if (stopped) {
    payer = localize('com_settings_models_pays_nobody');
  } else if (model?.service != null) {
    payer = localize('com_settings_models_pays_plan', { plan: BRAND[model.service] });
  } else if (model) {
    payer = localize('com_settings_models_pays_key', { key: model.providerLabel });
  }

  const help = HELP[job.id] ?? (job.help as TranslationKeys);
  const refused = job.refused != null ? REFUSED[job.refused] : undefined;
  const chosenModel = job.chosen != null ? data.models[job.chosen] : undefined;
  const notes: JSX.Element[] = [];
  if (job.stopped != null) {
    notes.push(
      <Note
        key="stopped"
        icon={TriangleAlert}
        tone="text-status-warning"
        text={stoppedText(job)}
      />,
    );
  }
  if (job.paused != null && model) {
    notes.push(
      <Note
        key="paused"
        icon={Pause}
        tone="text-status-info"
        text={pausedText(job.paused.resetsAt, model)}
      />,
    );
  }
  if (refused != null && job.chosen != null) {
    notes.push(
      <Note
        key="refused"
        icon={TriangleAlert}
        tone="text-status-warning"
        text={localize(refused, {
          model: chosenModel ? labelOf(chosenModel) : job.chosen,
        })}
      />,
    );
  }
  if (backToAutomatic) {
    notes.push(
      <div key="back" role="status">
        <Note
          icon={Check}
          tone="text-status-success"
          text={localize('com_settings_models_back_done')}
        />
      </div>,
    );
  }

  const panel =
    notes.length > 0 || open || job.id === 'initiative' ? (
      <div className="flex flex-col gap-3">
        {notes}
        {job.id === 'initiative' ? <InitiativeSwitch /> : null}
        {set.isError ? (
          <Callout tone="error">{localize('com_settings_models_save_failed')}</Callout>
        ) : null}
        {open ? (
          <Picker
            job={job}
            data={data}
            name={name}
            saving={set.isLoading}
            onCancel={onClose}
            onSave={(ref) => set.mutate({ job: job.id, ref }, { onSuccess: onClose })}
          />
        ) : null}
      </div>
    ) : null;

  return (
    <GridRow
      columns="jobs"
      testId={`my-job-${job.id}`}
      state={stopped ? 'stopped' : undefined}
      panelId={panelId}
      panel={panel}
    >
      <Cell>
        <p className="text-text-primary text-sm font-semibold break-words">{name}</p>
        <p className="text-text-secondary text-xs break-words">{localize(help)}</p>
      </Cell>
      <Cell label={localize('com_settings_models_col_model')}>
        <p className="text-sm break-words">{modelText}</p>
        {job.choosable && (!stopped || job.source === 'person') ? (
          <span
            className={cn(
              'mt-1 inline-block rounded border px-1.5 text-xs',
              job.source === 'person'
                ? 'border-text-primary font-medium'
                : 'border-border-medium text-text-secondary',
            )}
          >
            {localize(
              job.source === 'person'
                ? 'com_settings_models_tag_chosen'
                : 'com_settings_models_automatic',
            )}
          </span>
        ) : null}
      </Cell>
      <Cell label={localize('com_tenant_settings_services_col_pays')}>
        <p className="text-sm break-words">{payer}</p>
      </Cell>
      <Cell actions>
        {job.choosable ? (
          <Button
            type="button"
            variant="outline"
            aria-expanded={open}
            aria-controls={open ? panelId : undefined}
            aria-label={localize(
              open
                ? 'com_tenant_settings_jobs_close_label'
                : 'com_tenant_settings_jobs_change_label',
              { name },
            )}
            onClick={() => {
              set.reset();
              onToggle();
            }}
          >
            {localize(open ? 'com_tenant_settings_jobs_close' : 'com_tenant_settings_jobs_change')}
          </Button>
        ) : (
          <p className="text-text-secondary flex items-center gap-1.5 text-xs">
            <Lock aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            {localize('com_settings_models_administrator')}
          </p>
        )}
      </Cell>
    </GridRow>
  );
}

export default function MyModels() {
  const localize = useLocalize();
  const { data, isError, refetch } = useMyModels();
  const rounds = useInitiativeQuery().data?.available === true;
  const { data: config } = useGetStartupConfig();
  const [, setParams] = useSearchParams();
  const [open, setOpen] = useState<string | null>(null);

  const nameOf = (job: MyJob): string =>
    job.voice != null
      ? (config?.modelSpecs?.list.find((spec) => spec.name === job.voice)?.label ??
        job.label ??
        job.voice)
      : localize(job.name as TranslationKeys);

  const body = () => {
    if (isError) {
      return (
        <div>
          <Callout tone="error">{localize('com_settings_models_unavailable')}</Callout>
          <Button variant="outline" className="mt-3 min-h-11" onClick={() => void refetch()}>
            {localize('com_tenant_settings_reload')}
          </Button>
        </div>
      );
    }
    if (!data) {
      return <AreaLoading />;
    }
    /* Each only where the head has it on: Vera's rounds, and own agents. */
    const jobs = data.jobs.filter(
      (job) =>
        (job.id !== 'initiative' || rounds) &&
        (job.id !== 'agentDraft' || config?.ownAgents === true),
    );
    if (jobs.length > 0 && jobs.every((job) => job.stopped?.reason === 'no_model')) {
      return (
        <div>
          <Callout tone="warn">{localize('com_settings_models_nothing')}</Callout>
          <Button
            variant="outline"
            className="mt-3 min-h-11"
            onClick={() => setParams({ area: 'account' })}
          >
            {localize('com_settings_models_go_account')}
          </Button>
        </div>
      );
    }
    return (
      <Grid
        label={localize('com_settings_person_models')}
        columns="jobs"
        testId="my-models"
        headers={[
          { id: 'job', label: localize('com_settings_models_col_job') },
          { id: 'model', label: localize('com_settings_models_col_model') },
          { id: 'pays', label: localize('com_tenant_settings_services_col_pays') },
          { id: 'actions', label: localize('com_tenant_settings_pool_col_actions') },
        ]}
      >
        {GROUPS.filter((group) => jobs.some((job) => job.group === group)).map((group) => (
          <Fragment key={group}>
            <div role="row" className="bg-surface-secondary px-4 py-2">
              <div role="rowheader" className="text-xs font-semibold">
                {localize(`com_tenant_settings_jobs_group_${group}`)}
              </div>
            </div>
            {jobs
              .filter((job) => job.group === group)
              .map((job) => (
                <Row
                  key={job.id}
                  job={job}
                  data={data}
                  name={nameOf(job)}
                  open={open === job.id}
                  onToggle={() => setOpen(open === job.id ? null : job.id)}
                  onClose={() => setOpen(null)}
                />
              ))}
          </Fragment>
        ))}
      </Grid>
    );
  };

  return (
    <div data-testid="person-models">
      <AreaIntro
        title={localize('com_settings_person_models')}
        text={localize('com_settings_person_models_text')}
      />
      <p className="text-text-secondary mb-5 text-xs" data-testid="person-saves">
        {localize('com_settings_saves_server')}
      </p>
      {body()}
    </div>
  );
}
