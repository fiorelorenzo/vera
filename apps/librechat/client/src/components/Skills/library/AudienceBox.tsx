import { useId, useState } from 'react';
import { Checkbox } from '@librechat/client';
import type { ReactNode } from 'react';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import { Callout } from '~/components/TenantSettings/ui';
import { problemText } from '~/components/TenantSettings/useTenantSettings';
import type { Directory } from './directory';
import type { Audience, Reach } from './model';
import { reachWords } from './words';

const CHECKBOX = 'mt-0.5 size-5 shrink-0';
/** A native radio drawn with the theme's tokens: the browser's own is a white disc in dark mode. */
const RADIO =
  'mt-0.5 size-5 shrink-0 cursor-pointer appearance-none rounded-full border border-border-xheavy bg-surface-primary ring-offset-surface-primary checked:border-text-primary checked:bg-text-primary checked:ring-[5px] checked:ring-inset checked:ring-surface-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-primary focus-visible:ring-offset-2 disabled:cursor-not-allowed';

/**
 * "Arriva a": who gets a skill. For a skill of the person's own library it is the audience itself: the voices, the coding tools, and,
 * with two or more computers (or a skill already narrowed), every one or some, each change written at once through the audience route and never touching the skill's text. For a product or a
 * team skill, or a role that does not write the library, it is the same facts as words.
 */
export function AudienceBox({
  audience,
  reach,
  directory,
  onChange,
  busy,
  error,
  availability,
  paused = false,
}: {
  /** The skill's audience, when it is one the person may change; null for the product's and the team's, or a role that does not write the library. */
  audience: Audience | null;
  /** Who gets the skill, for the words. */
  reach: Reach;
  directory: Directory;
  onChange: (change: Partial<Audience>) => void;
  busy: boolean;
  error: unknown;
  /** The person's own switch for this skill ("Attiva" or "In pausa per me"), drawn under the heading: Arriva a is the one place that says whether the skill arrives. */
  availability?: ReactNode;
  /** The skill is paused for the person: its destinations stay as they were chosen and are shown off. */
  paused?: boolean;
}) {
  const localize = useLocalize();
  const machineMode = useId();
  // "Only on these machines" with none ticked yet: nothing is written until one is.
  const [choosing, setChoosing] = useState(false);

  const heading = (
    <>
      <h2 className="text-text-secondary text-xs font-semibold tracking-wide uppercase">
        {localize('com_skills_reach_title')}
      </h2>
      {availability}
    </>
  );

  if (!directory.ready) {
    return (
      <section
        className="border-border-light rounded-lg border p-3"
        aria-label={localize('com_skills_reach_title')}
        aria-busy="true"
      >
        {heading}
        <p role="status" className="text-text-secondary mt-1 text-sm">
          {localize('com_ui_loading')}
        </p>
      </section>
    );
  }

  if (audience === null) {
    return (
      <section
        className="border-border-light rounded-lg border p-3"
        aria-label={localize('com_skills_reach_title')}
      >
        {heading}
        <p className={cn('text-text-primary mt-1 text-sm', paused && 'opacity-60')}>
          {reachWords(localize, reach, directory)}
        </p>
      </section>
    );
  }

  const voiceOptions = [
    ...directory.voices,
    ...audience.voices
      .filter((id) => !directory.voices.some((voice) => voice.id === id))
      .map((id) => ({ id, label: id })),
  ];
  const machines = audience.machines;
  const someMachines = machines !== null || choosing;
  const gone = directory.machinesKnown
    ? (machines ?? []).filter((id) => !directory.machines.some((machine) => machine.id === id))
    : [];
  // With one computer there is nothing to choose between, unless the skill is already narrowed and may be widened.
  const offerMachines = machines !== null || directory.machines.length > 1;

  const goneLabel =
    gone.length > 1
      ? localize('com_skills_reach_disconnected_count', { count: gone.length })
      : localize('com_skills_reach_disconnected');

  const toggleVoice = (id: string) =>
    onChange({
      voices: audience.voices.includes(id)
        ? audience.voices.filter((voice) => voice !== id)
        : [...audience.voices, id],
    });

  const writeMachines = (next: string[]) => {
    setChoosing(false);
    // None left is "every machine" again: a coding tool that gets a skill on no machine gets it nowhere.
    onChange({ machines: next.length === 0 ? null : next });
  };

  const toggleMachine = (id: string) => {
    const current = machines ?? [];
    writeMachines(current.includes(id) ? current.filter((m) => m !== id) : [...current, id]);
  };

  return (
    <section
      className="border-border-light text-text-primary flex flex-col gap-3 rounded-lg border p-3"
      aria-label={localize('com_skills_reach_title')}
      aria-busy={busy}
    >
      {heading}
      <fieldset
        disabled={paused}
        className={cn(
          'flex flex-wrap items-start gap-x-6 gap-y-1 sm:flex-nowrap',
          paused && 'opacity-60',
        )}
      >
        <legend className="sr-only">{localize('com_skills_reach_voices')}</legend>
        <span aria-hidden="true" className="text-text-secondary w-36 shrink-0 py-2 text-sm">
          {localize('com_skills_reach_voices')}
        </span>
        <div className="flex min-w-0 flex-1 flex-wrap gap-x-5">
          {voiceOptions.map((voice) => (
            <label
              key={voice.id}
              className="flex min-h-11 cursor-pointer items-center gap-2 text-sm"
            >
              <Checkbox
                className={CHECKBOX}
                aria-label={voice.label}
                checked={audience.voices.includes(voice.id)}
                onCheckedChange={() => toggleVoice(voice.id)}
              />
              {voice.label}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset
        disabled={paused}
        className={cn(
          'flex flex-wrap items-start gap-x-6 gap-y-1 sm:flex-nowrap',
          paused && 'opacity-60',
        )}
      >
        <legend className="sr-only">{localize('com_skills_reach_agents')}</legend>
        <span aria-hidden="true" className="text-text-secondary w-36 shrink-0 py-2 text-sm">
          {localize('com_skills_reach_agents')}
        </span>
        <div className="flex min-w-0 flex-1 flex-col">
          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
            <Checkbox
              className={CHECKBOX}
              aria-label={localize('com_skills_reach_agents_yes')}
              checked={audience.agents}
              onCheckedChange={() => onChange({ agents: !audience.agents })}
            />
            {localize('com_skills_reach_agents_yes')}
          </label>
          <p className="text-text-secondary text-xs">{localize('com_skills_coding_tools_help')}</p>
          {audience.agents && offerMachines ? (
            <div
              className="flex flex-wrap items-center gap-x-5"
              role="group"
              aria-label={localize('com_skills_reach_on')}
            >
              <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                <input
                  type="radio"
                  name={machineMode}
                  className={RADIO}
                  checked={!someMachines}
                  onChange={() => {
                    setChoosing(false);
                    if (machines !== null) {
                      onChange({ machines: null });
                    }
                  }}
                />
                {localize('com_skills_reach_every_machine')}
              </label>
              <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                <input
                  type="radio"
                  name={machineMode}
                  className={RADIO}
                  checked={someMachines}
                  onChange={() => setChoosing(true)}
                />
                {localize('com_skills_reach_some_machines')}
              </label>
              {someMachines
                ? directory.machines.map((machine) => (
                    <label
                      key={machine.id}
                      className="flex min-h-11 cursor-pointer items-center gap-2 text-sm"
                    >
                      <Checkbox
                        className={CHECKBOX}
                        aria-label={machine.name}
                        checked={machines?.includes(machine.id) ?? false}
                        onCheckedChange={() => toggleMachine(machine.id)}
                      />
                      {machine.name}
                    </label>
                  ))
                : null}
              {gone.length > 0 ? (
                <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                  <Checkbox
                    className={CHECKBOX}
                    aria-label={goneLabel}
                    checked
                    onCheckedChange={() =>
                      writeMachines((machines ?? []).filter((id) => !gone.includes(id)))
                    }
                  />
                  {goneLabel}
                </label>
              ) : null}
            </div>
          ) : null}
          {audience.agents && gone.length > 0 && gone.length === machines?.length ? (
            <p className="text-status-warning text-xs">
              {localize('com_skills_to_agents_gone')}. {localize('com_skills_reach_widens')}
            </p>
          ) : null}
        </div>
      </fieldset>
      {error ? (
        <Callout tone="error">{problemText(error) || localize('com_skills_reach_failed')}</Callout>
      ) : null}
    </section>
  );
}
