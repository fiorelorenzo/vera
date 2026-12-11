import { useState } from 'react';
import type { ReactNode } from 'react';
import { Button, EmptyState } from '@librechat/client';
import { Sparkles } from 'lucide-react';
import { useGetStartupConfig } from '~/data-provider';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { AreaIntro, AreaLoading, Block, Callout, card } from '../ui';
import { Segmented } from '../Choices';
import { errorStatus, problemText } from '../useTenantSettings';
import { useSkillsCatalog, useTeamSkills } from '../useTeamSkills';
import type { CatalogSkill, SkillsCatalog, TeamSkillChange } from '../useTeamSkills';
import { RemoveSkillDialog } from '../skills/RemoveSkillDialog';
import { SkillDialog } from '../skills/SkillDialog';
import { SkillHistory } from '../skills/SkillHistory';
import { CatalogRow } from '../skills/CatalogRow';
import { SkillRow } from '../skills/SkillRow';
import { SourcesBlock } from '../skills/SourcesBlock';
import { usePeopleProfiles } from '../usePeople';
import type { AreaProps } from './types';

type Dialog = { kind: 'write'; name: string | null } | { kind: 'remove'; name: string } | null;
type Notice = { key: TranslationKeys; name: string } | null;

/** What a service answer to a save or a removal says to the person, as the key of its sentence. */
const noticeKey = (result: TeamSkillChange): TranslationKeys => {
  if (result.action === 'delete') {
    return 'com_tenant_settings_skills_removed';
  }
  return result.action === 'unchanged'
    ? 'com_tenant_settings_skills_unchanged'
    : 'com_tenant_settings_skills_saved';
};

type Readers = 'all' | 'voices' | 'agents';

/** The filter over every section: a name search and who reads the skill (LOR-727). */
const reads = (readers: Readers, voices: boolean, agents: boolean) =>
  readers === 'all' || (readers === 'voices' ? voices : agents);

/** The personal skills as one closed line: how many and by how many people, never whose or which. */
function PersonalLine({ personal }: { personal: SkillsCatalog['personal'] }) {
  const localize = useLocalize();
  if (personal === null) {
    return (
      <p className="text-text-secondary text-sm">
        {localize('com_tenant_settings_skills_personal_unavailable')}
      </p>
    );
  }
  if (personal.skills === 0) {
    return (
      <p className="text-text-secondary text-sm">
        {localize('com_tenant_settings_skills_personal_none')}
      </p>
    );
  }
  return (
    <p className="text-text-secondary text-sm">
      {localize('com_tenant_settings_skills_personal_line', {
        count: personal.skills,
        people: personal.people,
      })}
    </p>
  );
}

/** Every skill the assistant has, by where it comes from, and who reads it: the voices, the coding agents or both (LOR-727). */
export default function Skills({ lang }: AreaProps) {
  const localize = useLocalize();
  const { data: startupConfig } = useGetStartupConfig();
  const enabled = startupConfig?.teamSkillsEnabled === true;
  const skills = useTeamSkills(enabled);
  const catalog = useSkillsCatalog(enabled);
  const people = usePeopleProfiles(enabled);
  const sources = catalog.data?.sources ?? [];
  const [search, setSearch] = useState('');
  const [readers, setReaders] = useState<Readers>('all');
  const [dialog, setDialog] = useState<Dialog>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const close = () => setDialog(null);

  const intro = (action?: ReactNode) => (
    <AreaIntro
      title={localize('com_tenant_settings_area_skills')}
      text={localize('com_tenant_settings_skills_intro')}
      action={action}
    />
  );

  if (!enabled) {
    return (
      <>
        {intro()}
        <Callout tone="info">{localize('com_tenant_settings_skills_off')}</Callout>
      </>
    );
  }
  if (skills.isLoading || catalog.isLoading) {
    return <AreaLoading />;
  }
  if (errorStatus(skills.error) === 403) {
    return (
      <>
        {intro()}
        <Callout tone="warn">{localize('com_tenant_settings_skills_denied')}</Callout>
      </>
    );
  }
  if (skills.isError || !skills.data) {
    return (
      <>
        {intro()}
        <Callout tone="error">
          {problemText(skills.error) || localize('com_tenant_settings_skills_unavailable')}
        </Callout>
        <Button
          type="button"
          variant="outline"
          className="mt-3 min-h-11"
          onClick={() => void skills.refetch()}
        >
          {localize('com_tenant_settings_retry')}
        </Button>
      </>
    );
  }

  const { skills: list, canWrite, limits } = skills.data;
  const full = list.length >= limits.max;
  const done = (result: TeamSkillChange, name: string) => {
    setNotice({ key: noticeKey(result), name });
    close();
  };
  const needle = search.trim().toLowerCase();
  const nameMatches = (name: string) => needle === '' || name.toLowerCase().includes(needle);
  // A team skill reaches every voice and no coding agent; the other rows say it themselves.
  const teamRows = list.filter(
    (skill) => nameMatches(skill.name) && reads(readers, !skill.error, false),
  );
  const others = (origin: CatalogSkill['origin']) =>
    (catalog.data?.skills ?? []).filter(
      (skill) =>
        skill.origin === origin &&
        nameMatches(skill.name) &&
        reads(readers, skill.voices, skill.agents),
    );
  const product = others('product');
  const learned = others('learned');
  const narrowed = needle !== '' || readers !== 'all';
  const none = (
    <p className="text-text-secondary py-3 text-sm">
      {localize(
        narrowed ? 'com_tenant_settings_skills_no_match' : 'com_tenant_settings_skills_none_here',
      )}
    </p>
  );
  const unavailable = catalog.isError ? (
    <div>
      <Callout tone="error">{localize('com_tenant_settings_skills_catalog_unavailable')}</Callout>
      <Button
        type="button"
        variant="outline"
        className="mt-3 min-h-11"
        onClick={() => void catalog.refetch()}
      >
        {localize('com_tenant_settings_retry')}
      </Button>
    </div>
  ) : null;

  return (
    <>
      {intro()}
      <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-center">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          aria-label={localize('com_tenant_settings_skills_search')}
          placeholder={localize('com_tenant_settings_skills_search')}
          className="border-border-medium bg-surface-secondary text-text-primary focus-visible:outline-text-primary h-11 w-full min-w-0 rounded-lg border px-3 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 sm:w-auto sm:flex-1"
        />
        <Segmented
          label={localize('com_tenant_settings_skills_readers_label')}
          value={readers}
          onChange={(value) => setReaders(value as Readers)}
          options={[
            { value: 'all', label: localize('com_tenant_settings_skills_readers_all') },
            { value: 'voices', label: localize('com_tenant_settings_skills_used_voices') },
            { value: 'agents', label: localize('com_tenant_settings_skills_used_agents') },
          ]}
        />
      </div>
      <details className="border-border-light mb-6 rounded-lg border">
        <summary className="flex min-h-11 cursor-pointer items-center px-4 text-sm font-medium">
          {localize('com_tenant_settings_skills_combine_title')}
        </summary>
        <p className="border-border-light text-text-secondary border-t px-4 py-3 text-sm">
          {localize('com_tenant_settings_skills_combine')}
        </p>
      </details>
      {notice ? (
        <Callout tone="ok" role="status" className="mb-4">
          {localize(notice.key, { name: notice.name })}
        </Callout>
      ) : null}

      <Block
        title={localize('com_tenant_settings_skills_origin_product')}
        help={localize('com_tenant_settings_skills_section_product')}
      >
        {unavailable ??
          (product.length === 0 ? (
            none
          ) : (
            <ul className={card}>
              {product.map((skill) => (
                <CatalogRow key={skill.name} skill={skill} />
              ))}
            </ul>
          ))}
      </Block>

      <Block
        title={localize('com_tenant_settings_skills_origin_team')}
        help={localize('com_tenant_settings_skills_section_team')}
        action={
          canWrite ? (
            <Button
              type="button"
              className="min-h-11"
              disabled={full}
              aria-describedby={full ? 'team-skills-full' : undefined}
              onClick={() => {
                setNotice(null);
                setDialog({ kind: 'write', name: null });
              }}
            >
              {localize('com_tenant_settings_skills_write')}
            </Button>
          ) : undefined
        }
      >
        {canWrite && full ? (
          <p id="team-skills-full" className="text-text-secondary mb-3 text-sm">
            {localize('com_tenant_settings_skills_full', { max: limits.max })}
          </p>
        ) : null}
        {canWrite ? null : (
          <Callout tone="info" className="mb-3">
            {localize('com_tenant_settings_skills_read_only')}
          </Callout>
        )}
        {list.length === 0 && (
          <EmptyState
            icon={Sparkles}
            title={localize('com_tenant_settings_skills_empty_title')}
            description={localize('com_tenant_settings_skills_empty')}
          />
        )}
        {list.length > 0 && teamRows.length === 0 && none}
        {teamRows.length > 0 && (
          <ul className={card}>
            {teamRows.map((skill) => (
              <SkillRow
                key={skill.name}
                skill={skill}
                canWrite={canWrite}
                onEdit={() => {
                  setNotice(null);
                  setDialog({ kind: 'write', name: skill.name });
                }}
                onRemove={() => {
                  setNotice(null);
                  setDialog({ kind: 'remove', name: skill.name });
                }}
              />
            ))}
          </ul>
        )}
      </Block>

      <Block
        title={localize('com_tenant_settings_skills_origin_learned')}
        help={localize('com_tenant_settings_skills_section_learned')}
      >
        {unavailable ??
          (learned.length === 0 ? (
            none
          ) : (
            <ul className={card}>
              {learned.map((skill) => (
                <CatalogRow key={skill.name} skill={skill} />
              ))}
            </ul>
          ))}
      </Block>

      <Block
        title={localize('com_tenant_settings_skills_origin_personal')}
        help={localize('com_tenant_settings_skills_section_personal')}
      >
        <PersonalLine personal={catalog.data?.personal ?? null} />
      </Block>

      <Block
        title={localize('com_tenant_settings_skills_sources_title')}
        help={localize('com_tenant_settings_skills_sources_help')}
      >
        {sources.length === 0 ? (
          <p className="text-text-secondary text-sm">
            {localize('com_tenant_settings_skills_sources_none')}
          </p>
        ) : (
          <SourcesBlock sources={sources} people={people} lang={lang} />
        )}
      </Block>

      <SkillHistory canWrite={canWrite} />
      {dialog?.kind === 'write' ? (
        <SkillDialog name={dialog.name} limits={limits} onClose={close} onSaved={done} />
      ) : null}
      {dialog?.kind === 'remove' ? (
        <RemoveSkillDialog
          name={dialog.name}
          onClose={close}
          onRemoved={(r) => done(r, dialog.name)}
        />
      ) : null}
    </>
  );
}
