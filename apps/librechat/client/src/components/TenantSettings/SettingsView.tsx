import useIsPerson from '~/utils/person';
import { useState } from 'react';
import {
  Archive,
  RefreshCw,
  ArrowLeft,
  Bot,
  Boxes,
  ChevronRight,
  CodeXml,
  Globe,
  History as HistoryIcon,
  KeyRound,
  Mail as MailIcon,
  Palette,
  HardDrive,
  Plug,
  SlidersHorizontal,
  Sparkles,
  Users,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { Button, useMediaQuery } from '@librechat/client';
import { PAGE_SECTION_PARTS } from '~/components/Nav/Settings/types';
import type { RegistryPageSection } from '~/components/Nav/Settings/types';
import { useSettingsContext } from '~/components/Nav/Settings/context';
import { useRecoilValue } from 'recoil';
import OutsideConfirm from './OutsideConfirm';
import { PAGE_FORM, PAGE_LEADING, PAGE_PHONE_QUERY, PageShell } from '~/components/PageShell';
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
  barCount,
  signInUntested,
} from './ops';
import Settled from '~/components/Boot/Settled';
import { LeaveGuard } from './LeaveGuard';
import { GuideAreaContext } from '~/components/Guide/context';
import { isGuidePlace } from '~/components/Guide/places';
import GuideHelp from '~/components/Guide/GuideHelp';
import { SaveBar } from './SaveBar';
import { areaFor } from './models/pool';
import type { Staged } from './ops';
import Connections from './areas/Connections';
import Features from './areas/Features';
import Code from './areas/Code';
import Outside from './areas/Outside';
import Models from './areas/Models';
import General from './areas/General';
import History from './areas/History';
import People from './areas/People';
import Skills from './areas/Skills';
import Voices from './areas/Voices';
import Backup from './areas/Backup';
import Storage from './areas/Storage';
import Mail from './areas/Mail';
import Updates from './areas/Updates';
import SignIn from './areas/SignIn';
import type { AreaProps } from './areas/types';
import { JobStatus } from './JobStatus';
import SettingsSearch from './SettingsSearch';
import { ADMIN_TERMS, PERSON_TERMS, registryTerms, search, tokens } from './searchIndex';
import { PERSON_AREAS } from './person/areas';
import type { PersonArea } from './person/areas';
import { AreaLoading, Callout, ENTER } from './ui';
import {
  errorCode,
  errorStatus,
  problemText,
  useSaveChange,
  useSettingsSchema,
  useSettingsState,
  useSettingsTools,
} from './useTenantSettings';
import { useBackups, useSaveBackupSettings } from './useBackups';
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
    id: 'code',
    icon: CodeXml,
    title: 'com_tenant_settings_area_code',
    text: 'com_tenant_settings_area_code_text',
    View: Code,
  },
  {
    id: 'outside',
    icon: Globe,
    title: 'com_tenant_settings_area_outside',
    text: 'com_tenant_settings_area_outside_text',
    View: Outside,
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
    id: 'login',
    icon: KeyRound,
    title: 'com_tenant_settings_area_login',
    text: 'com_tenant_settings_area_login_text',
    View: SignIn,
  },
  {
    id: 'mail',
    icon: MailIcon,
    title: 'com_tenant_settings_area_mail',
    text: 'com_tenant_settings_area_mail_text',
    View: Mail,
  },
  {
    id: 'features',
    icon: SlidersHorizontal,
    title: 'com_tenant_settings_area_features',
    text: 'com_tenant_settings_area_features_text',
    View: Features,
  },
  {
    id: 'storage',
    icon: HardDrive,
    title: 'com_tenant_settings_area_storage',
    text: 'com_tenant_settings_area_storage_text',
    View: Storage,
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
  /* TENANT-ONLY: somebody still in the first minutes came here from them (the models, before a first chat can be answered). */
  const inFirstMinutes = useRecoilValue(store.user)?.personalization?.firstMinutes != null;
  const isPhone = useMediaQuery(PAGE_PHONE_QUERY);
  const [params, setParams] = useSearchParams();
  const startup = useGetStartupConfig();
  const startupConfig = startup.data;
  /** The request failed and nothing was ever cached: the config will not arrive by waiting, so nothing below may wait for it. */
  const startupFailed = startupConfig === undefined && startup.isError === true;
  const { sees } = useTenantSections();
  const settingsContext = useSettingsContext();
  const [query, setQuery] = useState('');
  /* TENANT-ONLY: somebody only in a team has their own sections alone, and no word of the installation's settings is asked. */
  const person = useIsPerson();
  const enabled = startupConfig?.settingsEnabled === true && !person;
  const state = useSettingsState(enabled);
  /**
   * The team's skills are an area only where the skills service is configured, and Backup and Updates only where the service
   * answers them: Backup to the owner, Updates to a person who holds `settings.write` (anyone else gets a 403).
   */
  const backups = useBackups(state.isSuccess);
  const updates = useUpdates(state.isSuccess);
  /**
   * The installation's areas are offered to a person who holds `settings.read`, Backup to the owner and Updates to a person who holds
   * `settings.write`. `/api/config` says so, so the rail is complete from its first frame; where it says nothing, the service's own answers decide.
   */
  const access = startupConfig?.settingsAccess;
  const refused = state.isError && (errorStatus(state.error) ?? 500) < 500;
  const isAdmin = enabled && !refused && (access?.read ?? state.isSuccess);
  /** Only while the saved configuration has access from outside on (`features.outside`): off, the area leaves no trace. */
  const outsideOn =
    (state.data?.config as { features?: { outside?: boolean } } | undefined)?.features?.outside ===
    true;
  const areas = AREAS.filter(
    (a) =>
      (a.id !== 'skills' || startupConfig?.teamSkillsEnabled === true) &&
      /* Listed while it is off too, to who can turn it on. */
      (a.id !== 'code' ||
        startupConfig?.codeEnabled === true ||
        (access?.write ?? state.data?.capabilities.includes('settings.write') === true)) &&
      (a.id !== 'outside' || outsideOn) &&
      (a.id !== 'backup' || (access?.owner ?? backups.isSuccess)) &&
      (a.id !== 'updates' || (access?.write ?? (updates.isSuccess || updates.data !== undefined))),
  );
  const schema = useSettingsSchema(state.isSuccess);
  const tools = useSettingsTools(state.isSuccess);
  const save = useSaveChange();
  const saveBackup = useSaveBackupSettings();
  const [staged, setStaged] = useState<Staged>(EMPTY_STAGED);
  /** Turning access from outside on stops the program keys made before it: asked first. */
  const [askingOutside, setAskingOutside] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [note, setNote] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);

  const offered: PersonArea[] = PERSON_AREAS.filter((a) =>
    a.offered({
      settingsEnabled: startupConfig?.settingsEnabled === true,
      person,
      memoryBrowserEnabled: startupConfig?.memoryBrowserEnabled === true,
      outsideEnabled: startupConfig?.outsideEnabled === true,
      sees,
    }),
  );
  const own = person ? offered.map((a) => ({ ...a, text: a.personText ?? a.text })) : offered;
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
    if (id === 'outside') return !state.isSuccess;
    if (id !== 'backup' && id !== 'updates') return false;
    if ((id === 'backup' ? access?.owner : access?.write) !== undefined) return false;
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
  const place = area && isGuidePlace(area.id) ? area.id : null;
  const choose = (id: string) => setParams({ area: id }, { replace: !isPhone });
  const count = barCount(staged);
  const canWrite = state.data?.capabilities.includes('settings.write') === true;
  const lowContrast = state.data ? paletteProblems(state.data.config, staged) : [];
  const untested = signInUntested(staged);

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
      onChange: (path, value) => {
        if (path.join('.') === 'features.outside' && value === true && !outsideOn) {
          setAskingOutside(true);
          return;
        }
        setStaged((s) => stage(s, state.data!.config, path, value));
      },
      onFile: (update) => setStaged(update),
      onJob: setJobId,
      section,
      tab,
      oneBuilder: startupConfig?.ownAgents === true,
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

  /**
   * One Save for everything in the bar: the owner's Backup settings go first, in their own call (they are not in the tenant file), then the
   * change to the tenant file. Whatever was sent leaves the bar; what failed stays in it with its reason.
   */
  const send = () => {
    const done = () => {
      setStaged(EMPTY_STAGED);
      setReviewing(false);
      setNote('');
    };
    const sendChange = () => {
      const { backup: _held, ...tenant } = staged;
      if (barCount(tenant) === 0) return done();
      save.mutate(buildRequest(tenant, state.data!.revision, note), {
        onSuccess: (result) => {
          done();
          if (result.job) setJobId(result.job.id);
        },
      });
    };
    if (!staged.backup) return sendChange();
    const { dir, schedule } = staged.backup;
    const held = {
      ...(dir !== undefined ? { dir: dir?.trim() || null } : {}),
      ...(schedule !== undefined ? { schedule } : {}),
    };
    saveBackup.mutate(held, {
      onSuccess: () => {
        setStaged(({ backup: _sent, ...rest }) => rest);
        sendChange();
      },
    });
  };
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
    ...(PERSON_TERMS[id] ?? ADMIN_TERMS[id] ?? []).filter(
      /* With one builder there is no choice of where agents are made. */
      (key) => !startupConfig?.ownAgents || key !== 'com_tenant_settings_voices_agents_title',
    ),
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

  const failure = save.error ?? saveBackup.error;
  /** A change the service refused, in the person's language, where the page has words of its own for why. */
  const refusal = (error: unknown): string | null => {
    const code = errorCode(error);
    if (code === 'owner_change') return localize('com_tenant_settings_owner_refused');
    if (code === 'files_on_host') return localize('com_tenant_settings_storage_refused_host');
    if (code === 'files_in_store') return localize('com_tenant_settings_storage_refused_store');
    return null;
  };
  const footer =
    count > 0 ? (
      <SaveBar
        staged={staged}
        config={state.data?.config}
        schema={schema.data}
        lang={lang}
        backup={backups.data}
        canWrite={canWrite}
        blocked={lowContrast.length > 0 || untested}
        saving={save.isLoading || saveBackup.isLoading}
        error={
          <>
            {lowContrast.length > 0 ? (
              <p role="alert" className="text-status-error text-sm">
                {localize('com_tenant_settings_palette_blocked')}
              </p>
            ) : null}
            {untested ? (
              <p role="alert" className="text-status-error text-sm">
                {localize('com_tenant_settings_login_untested')}
              </p>
            ) : null}
            {failure ? (
              <p role="alert" className="text-status-error text-sm">
                {conflict
                  ? localize('com_tenant_settings_conflict')
                  : (refusal(failure) ?? problemText(failure))}
              </p>
            ) : null}
          </>
        }
        reviewing={reviewing}
        onReview={() => setReviewing(true)}
        note={note}
        onNote={setNote}
        onSave={send}
        onDiscard={() => {
          setStaged(EMPTY_STAGED);
          setReviewing(false);
          save.reset();
          saveBackup.reset();
        }}
      />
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
      actions={isPhone && place ? <GuideHelp place={place} /> : undefined}
      footer={footer}
    >
      <LeaveGuard count={count} saving={save.isLoading || saveBackup.isLoading} />
      {inFirstMinutes ? (
        <Button asChild variant="outline" className="mb-4 min-h-11 self-start">
          <Link to="/welcome">
            <ArrowLeft aria-hidden="true" className="size-4" />
            {localize('com_welcome_return')}
          </Link>
        </Button>
      ) : null}
      {askingOutside && state.data ? (
        <OutsideConfirm
          onCancel={() => setAskingOutside(false)}
          onConfirm={() => {
            setAskingOutside(false);
            setStaged((s) => stage(s, state.data!.config, ['features', 'outside'], true));
          }}
        />
      ) : null}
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
            <LoadingWaitProvider>
              <Settled key={area?.id} fallback={<AreaLoading />}>
                <GuideAreaContext.Provider value={place}>{body()}</GuideAreaContext.Provider>
              </Settled>
            </LoadingWaitProvider>
          </div>
        </div>
      )}
    </PageShell>
  );
}
