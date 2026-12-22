import { useState } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import { useLocalize, useDebounce } from '~/hooks';
import { PanelContent, ListLoading } from '~/components/ui';
import SkillListPanel from '../lists/SkillList';
import FilterSkills from './FilterSkills';
import RulesEntry from './RulesEntry';
import { cn } from '~/utils';
// TENANT-ONLY: everything that reaches the person, in one section per origin, under the always-on rules.
import { SELECT } from '~/components/TenantSettings/ui';
import { useDirectory } from '../library/directory';
import { LibraryNotice } from '../library/LibraryNotice';
import { useSkillRows } from '../library/useSkillRows';
import { ORIGINS, RULES_PATH, reaches } from '../library/model';
import type { Destination, OriginKey } from '../library/model';

interface SkillsSidePanelProps {
  className?: string;
}

const CAPTION = 'text-text-secondary flex items-baseline gap-1 pt-0.5 ps-3 text-xs font-normal';

/**
 * Skills sidebar panel: captioned sections that are always open, "Always on" with the rules first, then one per origin. The captions and
 * the rules entry are drawn on the first frame; counts and rows fill in, so nothing moves to make room for what arrives.
 */
export default function SkillsSidePanel({ className }: SkillsSidePanelProps) {
  const localize = useLocalize();
  const { skillId: activeSkillId } = useParams();
  const location = useLocation();
  const [searchTerm, setSearchTerm] = useState('');
  const search = useDebounce(searchTerm, 250);
  const [chosenDestination, setDestination] = useState<Destination>('everywhere');
  const { rows, state, showRules, library, unreachable, isLoading, isError, isReading } =
    useSkillRows(search);
  const directory = useDirectory();
  // With no answer from the skills service there is nothing to filter on: the filter is off and shows everything.
  const destination = unreachable ? 'everywhere' : chosenDestination;
  // Where a skill comes from is the library's word: until it has spoken, no row is put in a section it might leave.
  const read = !isLoading && state !== 'loading';
  const shown = read ? rows.filter((row) => reaches(row.reach, destination)) : [];
  const counted = read && !isReading && !isError;
  const filtering = search !== '' || destination !== 'everywhere';

  const section = (key: OriginKey) => {
    const inSection = shown.filter((row) => row.origin.key === key);
    return (
      <section key={key} aria-labelledby={`skills-section-${key}`} className="mt-2">
        <h3 id={`skills-section-${key}`} className={CAPTION}>
          {localize(`com_skills_filter_origin_${key}` as const)}
          {counted ? <span className="text-text-tertiary"> · {inSection.length}</span> : null}
        </h3>
        {inSection.length > 0 ? (
          <SkillListPanel rows={inSection} activeSkillId={activeSkillId} />
        ) : null}
      </section>
    );
  };

  return (
    <div
      className={cn(
        'border-border-light flex h-full w-full flex-col overflow-hidden border-e pt-2',
        className,
      )}
    >
      <FilterSkills searchTerm={searchTerm} onSearchChange={(e) => setSearchTerm(e.target.value)} />
      <div className="shrink-0 px-3 pb-2">
        <select
          aria-label={localize('com_skills_filter_dest_label')}
          className={SELECT}
          value={destination}
          disabled={unreachable}
          onChange={(event) => setDestination(event.target.value as Destination)}
        >
          <option value="everywhere">{localize('com_skills_filter_dest_everywhere')}</option>
          <option value="voices">{localize('com_skills_filter_dest_voices')}</option>
          <option value="agents">{localize('com_skills_filter_dest_agents')}</option>
          {directory.machines.map((machine) => (
            <option key={machine.id} value={`machine:${machine.id}`}>
              {machine.name}
            </option>
          ))}
        </select>
      </div>

      {/* Only the list scrolls */}
      {/* Never the list's own flag: the loader would take the captions' place. */}
      <PanelContent isLoading={false} className="px-3 pb-3">
        {unreachable ? (
          <div className="mb-2">
            <LibraryNotice onRetry={() => void library.refetch()} busy={library.isFetching} />
          </div>
        ) : null}
        {showRules ? (
          <section aria-labelledby="skills-section-always">
            <h3 id="skills-section-always" className={CAPTION}>
              {localize('com_skills_section_always')}
            </h3>
            <RulesEntry
              active={location.pathname === RULES_PATH}
              ready={library.isSuccess}
              unreachable={unreachable}
            />
          </section>
        ) : null}
        {isError ? (
          <p role="alert" className="text-status-error px-3 py-2 text-xs">
            {localize('com_ui_skills_load_error')}
          </p>
        ) : null}
        {/* With the service down nothing says where a skill comes from: one plain list, in the head's order. */}
        {unreachable ? (
          <div className="mt-2">
            <SkillListPanel rows={shown} activeSkillId={activeSkillId} />
          </div>
        ) : (
          ORIGINS.map(section)
        )}
        {counted && filtering && shown.length === 0 ? (
          <p className="text-text-secondary px-3 py-4 text-center text-xs">
            {localize('com_skills_filter_none')}
          </p>
        ) : null}
        {!read ? <ListLoading /> : null}
      </PanelContent>
    </div>
  );
}
