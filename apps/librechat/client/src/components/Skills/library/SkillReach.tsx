import { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import type { TSkill } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import { AudienceBox } from './AudienceBox';
import { Availability } from './Availability';
import { useDirectory } from './directory';
import { HistoryList } from './HistoryList';
import { HISTORY_MAX, originOf, personOf, reachOf } from './model';
import { Provenance } from './Provenance';
import { LibraryNotice } from './LibraryNotice';
import { useHistory, useLibraryState, useSetAudience, useUndo } from './api';

/**
 * What the Skills page knows about one skill beyond its text (LOR-924): where it comes from, who gets it, and, for the person's own
 * library, its history. `active` is false where there is no library (the page is then what it was) and for a skill the head's database
 * still holds, which has no origin or audience to speak of.
 */
export function useSkillFacts(skill: TSkill) {
  const { state, library } = useLibraryState();
  const directory = useDirectory();
  const person = personOf(skill);
  const entry = useMemo(
    () =>
      person !== undefined
        ? library.data?.skills.find((candidate) => candidate.name === skill.name)
        : undefined,
    [library.data, person, skill.name],
  );
  const active = library.isSuccess && skill.source === 'deployment';
  return {
    state,
    library,
    active,
    /** The skill is in the person's own library: its audience and history are theirs to read and change. */
    inLibrary: active && entry !== undefined,
    entry,
    canWrite: library.data?.canWrite === true,
    origin: originOf(skill, entry),
    reach: reachOf(skill, entry),
    directory,
  };
}

/** The skills service did not answer: one notice in place of what it would say (origin, audience, history), with a way to ask again. */
export function SkillNotice({ skill }: { skill: TSkill }) {
  const { state, library } = useSkillFacts(skill);
  if (state !== 'unreachable' || skill.source !== 'deployment') {
    return null;
  }
  return <LibraryNotice onRetry={() => void library.refetch()} busy={library.isFetching} />;
}

/** The line under a skill's name: its origin, who wrote it and who changed it last. */
export function SkillLine({ skill }: { skill: TSkill }) {
  const facts = useSkillFacts(skill);
  const history = useHistory({ name: skill.name, limit: HISTORY_MAX }, facts.inLibrary);
  if (!facts.active) {
    return null;
  }
  return (
    <Provenance
      origin={facts.origin}
      entries={history.data?.entries}
      directory={facts.directory}
      updatedAt={facts.entry?.updatedAt}
    />
  );
}

/** "Arriva a" and "Storia" of a skill. Keyed by the skill, so one skill's error or half-made choice never shows on the next. */
export function SkillBoxes({
  skill,
  paused,
  onPausedChange,
}: {
  skill: TSkill;
  /** The skill is paused for the person; the switch is part of "Arriva a". */
  paused: boolean;
  onPausedChange: (paused: boolean) => void;
}) {
  return <Boxes key={skill._id} skill={skill} paused={paused} onPausedChange={onPausedChange} />;
}

function Boxes({
  skill,
  paused,
  onPausedChange,
}: {
  skill: TSkill;
  paused: boolean;
  onPausedChange: (paused: boolean) => void;
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const facts = useSkillFacts(skill);
  const history = useHistory({ name: skill.name, limit: HISTORY_MAX }, facts.inLibrary);
  const audience = useSetAudience();
  const undo = useUndo({
    skillId: skill._id,
    name: skill.name,
    onGone: () => navigate('/skills', { replace: true }),
  });
  if (!facts.active) {
    return null;
  }

  return (
    <div className="flex flex-col gap-3">
      <AudienceBox
        audience={facts.inLibrary && facts.canWrite ? (facts.entry?.audience ?? null) : null}
        reach={facts.reach}
        directory={facts.directory}
        busy={audience.isLoading}
        error={audience.error}
        paused={paused}
        availability={<Availability paused={paused} onChange={onPausedChange} />}
        onChange={(change) => audience.mutate({ name: skill.name, audience: change })}
      />
      {facts.inLibrary ? (
        <section
          className="border-border-light rounded-lg border p-3"
          aria-label={localize('com_skills_history_title')}
        >
          <h2 className="text-text-secondary mb-1 text-xs font-semibold tracking-wide uppercase">
            {localize('com_skills_history_title')}
          </h2>
          {history.data ? (
            <HistoryList
              entries={history.data.entries}
              directory={facts.directory}
              onUndo={facts.canWrite ? (commit) => undo.mutate(commit) : undefined}
              undoing={undo.isLoading ? (undo.variables ?? '') : null}
              error={undo.error}
            />
          ) : (
            <p role="status" className="text-text-secondary text-sm">
              {history.isError
                ? localize('com_skills_history_unavailable')
                : localize('com_ui_loading')}
            </p>
          )}
        </section>
      ) : null}
    </div>
  );
}
