import { useState } from 'react';
import {
  Archive,
  RefreshCw,
  ArrowLeft,
  Bot,
  Boxes,
  ChevronRight,
  History as HistoryIcon,
  Palette,
  Plug,
  SlidersHorizontal,
  Sparkles,
  Users,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { Button, Textarea, useMediaQuery } from '@librechat/client';
import { PAGE_SECTION_PARTS } from '~/components/Nav/Settings/types';
import type { RegistryPageSection } from '~/components/Nav/Settings/types';
import { useSettingsContext } from '~/components/Nav/Settings/context';
import { useRecoilValue } from 'recoil';
import {
  PAGE_FORM,
  PAGE_FRAME,
  PAGE_LEADING,
  PAGE_PHONE_QUERY,
  PageShell,
} from '~/components/PageShell';
import { useGetStartupConfig } from '~/data-provider';
import useTenantSections from '~/hooks/Nav/useTenantSections';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { LOADING_FILLS_ROOM, LoadingWaitProvider } from '~/components/Loading';
import { cn } from '~/utils';
import store from '~/store';
import { LogoPalette } from '~/components/Logo';
import type { LogoPaletteMap } from '~/components/Logo';
import {
  EMPTY_STAGED,
  buildRequest,
  currentValue,
  paletteProblems,
  stage,
  stagedCount,
} from './ops';
import { ChangeSummary } from './ChangeSummary';
import { areaFor } from './models/pool';
import type { Staged } from './ops';
import Connections from './areas/Connections';
import Features from './areas/Features';
import Models from './areas/Models';
import General from './areas/General';
import History from './areas/History';
import People from './areas/People';
import Skills from './areas/Skills';
import Voices from './areas/Voices';
import Backup from './areas/Backup';
import Updates from './areas/Updates';
import type { AreaProps } from './areas/types';
import { JobStatus } from './JobStatus';
import SettingsSearch from './SettingsSearch';
import { ADMIN_TERMS, PERSON_TERMS, registryTerms, search, tokens } from './searchIndex';
import { PERSON_AREAS } from './person/areas';
import type { PersonArea } from './person/areas';
import { AreaLoading, Callout, ENTER, SAVE } from './ui';
import {
  errorStatus,
  problemText,
  useSaveChange,
  useSettingsSchema,
  useSettingsState,
  useSettingsTools,
} from './useTenantSettings';
import { useBackups } from './useBackups';
import { useUpdates } from './useUpdates';

type Area = {
  id: string;
  icon: LucideIcon;
  title: TranslationKeys;
  text: TranslationKeys;
  /** A page of gridded tables needs more room than a form. */
  wide?: boolean;
  View: (props: AreaProps) => JSX.Element | null;
};

/** The areas, in the order a person reads them: who the assistant is, what it can do, what is connected to it, who may, what is on. */
const AREAS: Area[] = [
  {
    id: 'general',
    icon: Palette,
    title: 'com_tenant_settings_area_general',
    text: 'com_tenant_settings_area_general_text',
    View: General,
  },
  {
    id: 'voices',
    icon: Bot,
    title: 'com_tenant_settings_area_voices',
    text: 'com_tenant_settings_area_voices_text',
    View: Voices,
  },
  {
    id: 'skills',
    icon: Sparkles,
    title: 'com_tenant_settings_area_skills',
    text: 'com_tenant_settings_area_skills_text',
    View: Skills,
  },
  {
    id: 'connections',
    icon: Plug,
    title: 'com_tenant_settings_area_connections',
    text: 'com_tenant_settings_area_connections_text',
    wide: true,
    View: Connections,
  },
  {
    id: 'models',
    icon: Boxes,
    title: 'com_tenant_settings_area_models',
    text: 'com_tenant_settings_area_models_text',
    wide: true,
    View: Models,
  },
  {
    id: 'people',
    icon: Users,
    title: 'com_tenant_settings_area_people',
    text: 'com_tenant_settings_area_people_text',
    wide: true,
    View: People,
  },
  {
    id: 'features',
    icon: SlidersHorizontal,
    title: 'com_tenant_settings_area_features',
    text: 'com_tenant_settings_area_features_text',
    View: Features,
  },
  {
    id: 'history',
    icon: HistoryIcon,
    title: 'com_tenant_settings_area_history',
    text: 'com_tenant_settings_area_history_text',
    View: History,
  },
  {
    id: 'backup',
    icon: Archive,
    title: 'com_tenant_settings_area_backup',
    text: 'com_tenant_settings_area_backup_text',
    View: Backup,
  },
  {
    id: 'updates',
    icon: RefreshCw,
    title: 'com_tenant_settings_area_updates',
    text: 'com_tenant_settings_area_updates_text',
    View: Updates,
  },
];

type RailGroup = {
  id: 'person' | 'admin';
  heading: TranslationKeys;
  /** Said under the heading on a phone's list page. */
  text?: TranslationKeys;
  items: Array<Pick<Area, 'id' | 'icon' | 'title' | 'text'>>;
};

/**
 * The rail of Impostazioni: the person's own sections first and, for an administrator only, the Amministrazione group of the installation's areas. It is the
 * left column on a desktop and the first page on a phone, where each entry carries its words. No name is in it twice: an area that exists on both sides is
 * named for its side.
 */
function Rail({
  groups,
  active,
  onPick,
  page,
  matches,
}: {
  groups: RailGroup[];
  active: string | null;
  onPick: (id: string) => void;
  page: boolean;
  /** While a search is typed: the labels inside each section that hold its words, said under the section's name. */
  matches: Record<string, string[]>;
}) {
  const localize = useLocalize();
  return (
    <nav aria-label={localize('com_tenant_settings_title')} className={cn(page && ENTER)}>
      {groups.map(({ id: groupId, heading, text, items }) => (
        <div
          key={groupId}
          role="group"
          aria-labelledby={`settings-group-${groupId}`}
          className="mb-3 last:mb-0"
        >
          <h2
            id={`settings-group-${groupId}`}
            className="text-text-secondary px-3 pt-2 pb-1 text-xs font-semibold"
          >
            {localize(heading)}
          </h2>
          {page && text ? (
            <p className="text-text-secondary px-3 pb-1 text-xs">{localize(text)}</p>
          ) : null}
          <ul className={cn('flex flex-col', page ? 'divide-border-light divide-y' : 'gap-0.5')}>
            {items.map(({ id, icon: Icon, title, text: words }) => {
              const current = id === active;
              const matched = matches[id]?.join(', ');
              const underTitle = matched || (page ? localize(words) : '');
              return (
                <li key={id}>
                  <button
                    type="button"
                    aria-current={current ? 'page' : undefined}
                    onClick={() => onPick(id)}
                    className={cn(
                      'duration-motion-fast hover:bg-surface-hover flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2',
                      current && 'bg-surface-active-alt',
                    )}
                  >
                    <Icon aria-hidden="true" className="text-text-secondary h-5 w-5 shrink-0" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium">{localize(title)}</span>
                      {underTitle ? (
                        <span
                          className={cn('text-text-secondary block text-xs', matched && 'truncate')}
                        >
                          {underTitle}
                        </span>
                      ) : null}
                    </span>
                    {page ? (
                      <ChevronRight aria-hidden="true" className="text-text-secondary h-4 w-4" />
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

export default function SettingsView() {
  const localize = useLocalize();
  const lang = useRecoilValue(store.lang);
  const isPhone = useMediaQuery(PAGE_PHONE_QUERY);
  const [params, setParams] = useSearchParams();
  const startup = useGetStartupConfig();
  const startupConfig = startup.data;
  /** The request failed and nothing was ever cached: the config will not arrive by waiting, so nothing below may wait for it. */
  const startupFailed = startupConfig === undefined && startup.isError === true;
  const { sees } = useTenantSections();
  const settingsContext = useSettingsContext();
  const [query, setQuery] = useState('');
  const enabled = startupConfig?.settingsEnabled === true;
  const state = useSettingsState(enabled);
  /**
   * The team's skills are an area only where the skills service is configured, and the owner's Backup and Updates only where the
   * service answers them (anyone else gets a 403).
   */
  const backups = useBackups(state.isSuccess);
  const updates = useUpdates(state.isSuccess);
  /** The installation's areas are offered to a person the Settings service answers for (`settings.read`); anyone else has their own sections only. */
  const isAdmin = state.isSuccess && startupConfig?.settingsAccess?.read !== false;
  const areas = AREAS.filter(
    (a) =>
      (a.id !== 'skills' || startupConfig?.teamSkillsEnabled === true) &&
      (a.id !== 'backup' || backups.isSuccess) &&
      (a.id !== 'updates' || updates.isSuccess || updates.data !== undefined),
  );
  const schema = useSettingsSchema(state.isSuccess);
  const tools = useSettingsTools(state.isSuccess);
  const save = useSaveChange();
  const [staged, setStaged] = useState<Staged>(EMPTY_STAGED);
  const [reviewing, setReviewing] = useState(false);
  const [note, setNote] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);

  const own: PersonArea[] = PERSON_AREAS.filter((a) =>
    a.offered({
      settingsEnabled: enabled,
      memoryBrowserEnabled: startupConfig?.memoryBrowserEnabled === true,
      sees,
    }),
  );
  const { id: askedId, section, tab } = areaFor(params.get('area'));
  const knownOwn = own.find((a) => a.id === askedId);
  const knownAdmin = knownOwn ? undefined : areas.find((a) => a.id === askedId);
  /** Until the startup config has arrived (or failed) nothing is known yet: the area keeps loading instead of saying "no access". */
  const denied =
    (startupConfig !== undefined || startupFailed) &&
    (!enabled ||
      (state.isError && errorStatus(state.error) !== undefined && errorStatus(state.error)! < 500));
  /**
   * The address names an area of the installation that is not known to be offered: Backup and Updates are offered only after the Settings service and a query of
   * their own, Skills after the startup config. While that is pending the page keeps its one loader instead of showing another section first; when the
   * startup config failed it says the settings are unavailable; a query that failed or answered "no" settles it and the page falls back to a section of the person's own.
   */
  const offerPending = (id: string): boolean => {
    if (startupFailed || denied || state.isError) return false;
    if (startupConfig === undefined) return true;
    if (id !== 'backup' && id !== 'updates') return false;
    if (!state.isSuccess) return true;
    const query = id === 'backup' ? backups : updates;
    return !query.isSuccess && !query.isError && query.data === undefined;
  };
  const awaiting =
    !knownOwn &&
    !knownAdmin &&
    AREAS.some((a) => a.id === askedId && (startupFailed || offerPending(a.id)));
  /** A desktop always shows a section; a phone shows the rail until one is chosen. */
  const area = awaiting ? undefined : (knownOwn ?? knownAdmin ?? (isPhone ? undefined : own[0]));
  /** The section on show is the person's own, or an area of the installation's: what it needs from the Settings service is only the second's. */
  const ownArea = area && own.some((a) => a.id === area.id) ? (area as PersonArea) : undefined;
  const adminArea = ownArea ? undefined : knownAdmin;
  const choose = (id: string) => setParams({ area: id }, { replace: !isPhone });
  const count = stagedCount(staged);
  const canWrite = state.data?.capabilities.includes('settings.write') === true;
  const lowContrast = state.data ? paletteProblems(state.data.config, staged) : [];

  const body = () => {
    if (ownArea) return <ownArea.View />;
    if (startupFailed)
      return (
        <div>
          <Callout tone="error">{localize('com_tenant_settings_unavailable')}</Callout>
          <Button
            variant="outline"
            className="mt-3 min-h-11"
            onClick={() => void startup.refetch()}
          >
            {localize('com_tenant_settings_reload')}
          </Button>
        </div>
      );
    if (denied) return <Callout tone="warn">{localize('com_tenant_settings_denied')}</Callout>;
    if (state.isError || schema.isError)
      return (
        <div>
          <Callout tone="error">{localize('com_tenant_settings_unavailable')}</Callout>
          <Button
            variant="outline"
            className="mt-3 min-h-11"
            onClick={() => {
              void state.refetch();
              void schema.refetch();
            }}
          >
            {localize('com_tenant_settings_reload')}
          </Button>
        </div>
      );
    if (awaiting || !state.data || !schema.data) return <AreaLoading />;
    if (!adminArea) return null;
    const props: AreaProps = {
      schema: schema.data,
      state: state.data,
      staged,
      lang,
      canWrite,
      catalog: tools.data ?? { servers: {}, own: {} },
      onChange: (path, value) => setStaged((s) => stage(s, state.data!.config, path, value)),
      onFile: (update) => setStaged(update),
      onJob: setJobId,
      section,
      tab,
    };
    // The letter mark of a connector or a site with no logo is drawn in one hue of the tenant's palette, with what is staged in it.
    const palette = currentValue(state.data.config, staged, ['brand', 'palette']) as
      | LogoPaletteMap
      | undefined;
    return (
      <LogoPalette.Provider value={palette}>
        <adminArea.View key={adminArea.id} {...props} />
      </LogoPalette.Provider>
    );
  };

  const send = () =>
    save.mutate(buildRequest(staged, state.data!.revision, note), {
      onSuccess: (result) => {
        setStaged(EMPTY_STAGED);
        setReviewing(false);
        setNote('');
        if (result.job) setJobId(result.job.id);
      },
    });
  const conflict = errorStatus(save.error) === 409;
  /** The phone's first page is the rail itself; every other view has the section's own page. */
  const listPage = isPhone && !area && !awaiting;
  const allGroups: RailGroup[] = [
    { id: 'person', heading: 'com_settings_group_person', items: own },
    ...(isAdmin
      ? [
          {
            id: 'admin',
            heading: 'com_settings_group_admin',
            text: 'com_tenant_settings_subtitle',
            items: areas,
          } satisfies RailGroup,
        ]
      : []),
  ];
  /** The words inside a section: what the registry shows this person in it, or the headings the area is made of. */
  const termsOf = (id: string): TranslationKeys[] => [
    ...(id in PAGE_SECTION_PARTS
      ? registryTerms(PAGE_SECTION_PARTS[id as RegistryPageSection], settingsContext)
      : []),
    ...(PERSON_TERMS[id] ?? ADMIN_TERMS[id] ?? []),
  ];
  /** The sections that answer a search, in the rail's order, and under each the labels that matched. */
  const answer = (typed: string) => {
    if (tokens(typed).length === 0) return { groups: allGroups, matches: {} };
    const matches: Record<string, string[]> = {};
    const found = allGroups
      .map((group) => ({
        ...group,
        items: group.items.filter((item) => {
          const hit = search(
            typed,
            localize(item.title),
            localize(item.text),
            termsOf(item.id).map((key) => localize(key)),
          );
          if (hit) matches[item.id] = hit.labels;
          return hit !== null;
        }),
      }))
      .filter((group) => group.items.length > 0);
    return { groups: found, matches };
  };
  const searching = tokens(query).length > 0;
  const { groups, matches } = answer(query);
  const answers = groups.flatMap((group) => group.items);
  /** A desktop shows the section that answers as the word is typed, unless the one on show already does; a phone stays on its list until one is chosen. */
  const onQuery = (typed: string) => {
    setQuery(typed);
    if (isPhone || tokens(typed).length === 0) return;
    const ids = answer(typed).groups.flatMap((group) => group.items.map((item) => item.id));
    if (ids.length > 0 && !ids.includes(area?.id ?? '')) choose(ids[0]);
  };
  const searchField = (
    <SettingsSearch
      value={query}
      onChange={onQuery}
      onSubmit={() => answers[0] && choose(answers[0].id)}
      count={searching ? answers.length : undefined}
    />
  );
  const rail = (page: boolean) =>
    searching && answers.length === 0 ? (
      <div className="text-text-secondary px-1 text-sm">
        <p>{localize('com_settings_search_none', { query: query.trim() })}</p>
        <Button variant="outline" className="mt-3 min-h-11" onClick={() => setQuery('')}>
          {localize('com_settings_search_clear')}
        </Button>
      </div>
    ) : (
      <Rail
        groups={groups}
        active={page ? null : (area?.id ?? null)}
        onPick={choose}
        page={page}
        matches={matches}
      />
    );

  const footer =
    count > 0 ? (
      <div className="border-border-light bg-presentation motion-safe:animate-in motion-safe:slide-in-from-bottom-2 z-20 border-t py-3 motion-safe:duration-200">
        <div className={cn(PAGE_FRAME, 'flex flex-col gap-2')}>
          <p aria-live="polite" className="text-sm font-medium">
            {localize(
              count === 1 ? 'com_tenant_settings_staged_one' : 'com_tenant_settings_staged_other',
              { count },
            )}
          </p>
          {reviewing ? (
            <>
              <ChangeSummary
                staged={staged}
                config={state.data?.config}
                schema={schema.data}
                lang={lang}
              />
              <Textarea
                rows={2}
                aria-label={localize('com_tenant_settings_note')}
                placeholder={localize('com_tenant_settings_note')}
                className="bg-surface-secondary rounded-lg"
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </>
          ) : null}
          {lowContrast.length > 0 ? (
            <p role="alert" className="text-status-error text-sm">
              {localize('com_tenant_settings_palette_blocked')}
            </p>
          ) : null}
          {save.error ? (
            <p role="alert" className="text-status-error text-sm">
              {conflict ? localize('com_tenant_settings_conflict') : problemText(save.error)}
            </p>
          ) : null}
          <div className="flex gap-2">
            {!reviewing ? (
              <Button variant="outline" className="min-h-11" onClick={() => setReviewing(true)}>
                {localize('com_tenant_settings_review')}
              </Button>
            ) : null}
            <Button
              loading={save.isLoading}
              disabled={!canWrite || lowContrast.length > 0}
              className={SAVE}
              onClick={send}
            >
              {localize('com_tenant_settings_save')}
            </Button>
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => {
                setStaged(EMPTY_STAGED);
                setReviewing(false);
                save.reset();
              }}
            >
              {localize('com_tenant_settings_discard')}
            </Button>
          </div>
        </div>
      </div>
    ) : null;

  return (
    <PageShell
      width="wide"
      title={isPhone && area ? localize(area.title) : localize('com_tenant_settings_title')}
      leading={
        isPhone && area ? (
          <Button
            variant="header-action"
            size="icon"
            className={PAGE_LEADING}
            aria-label={localize('com_tenant_settings_back_to_areas')}
            onClick={() => setParams({}, { replace: false })}
          >
            <ArrowLeft aria-hidden="true" className="h-5 w-5" />
          </Button>
        ) : undefined
      }
      footer={footer}
    >
      {jobId ? (
        <div className="mb-4">
          <JobStatus id={jobId} />
        </div>
      ) : null}
      {listPage ? (
        <>
          {searchField}
          {rail(true)}
        </>
      ) : (
        <div
          className={cn(
            'flex min-h-0 flex-1 flex-col',
            !isPhone && 'md:grid md:grid-cols-[14rem_minmax(0,1fr)] md:gap-8',
          )}
        >
          {!isPhone ? (
            <div className="sticky top-24 hidden self-start md:block">
              {searchField}
              {rail(false)}
            </div>
          ) : null}
          <div className={cn('min-w-0', area?.wide ? 'w-full' : PAGE_FORM, LOADING_FILLS_ROOM)}>
            <LoadingWaitProvider>{body()}</LoadingWaitProvider>
          </div>
        </div>
      )}
    </PageShell>
  );
}
