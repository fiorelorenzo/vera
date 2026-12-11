import { Segmented } from '~/components/TenantSettings/Choices';
import { useLocalize } from '~/hooks';

/**
 * The person's own switch for one skill, as the Skill sheet drew it (LOR-1079, answer A): not a second control beside "Arriva a" but a state of it,
 * "Attiva" or "In pausa per me". Paused, the skill reaches none of the person's destinations and nobody else's change; the destinations they chose
 * are kept and shown off.
 */
export function Availability({
  paused,
  onChange,
}: {
  paused: boolean;
  onChange: (paused: boolean) => void;
}) {
  const localize = useLocalize();
  return (
    <div className="mt-2 flex flex-col gap-1.5" data-testid="skill-availability">
      <Segmented
        label={localize('com_skills_availability_label')}
        options={[
          { value: 'on', label: localize('com_skills_availability_on') },
          { value: 'paused', label: localize('com_skills_availability_paused') },
        ]}
        value={paused ? 'paused' : 'on'}
        onChange={(value) => onChange(value === 'paused')}
      />
      {paused ? (
        <p className="text-text-secondary text-xs">{localize('com_skills_availability_note')}</p>
      ) : null}
    </div>
  );
}

/** A skill the head's database still holds has no destinations to choose, but the person can still pause it: "Arriva a" with the switch alone. */
export function AvailabilitySection({
  paused,
  onChange,
}: {
  paused: boolean;
  onChange: (paused: boolean) => void;
}) {
  const localize = useLocalize();
  return (
    <section
      className="border-border-light rounded-lg border p-3"
      aria-label={localize('com_skills_reach_title')}
    >
      <h2 className="text-text-secondary text-xs font-semibold tracking-wide uppercase">
        {localize('com_skills_reach_title')}
      </h2>
      <Availability paused={paused} onChange={onChange} />
    </section>
  );
}
