import { useState } from 'react';
import { Segmented } from './Choices';
import type { PeopleProfiles } from './usePeople';

const ALL = '';

/**
 * The filter by person that the administrator's Browsers, Machines and Repositories tables share (LOR-932, LOR-943): `counts` is how many rows each
 * owner has. It is offered only where there is more than one owner to tell apart, and a person who no longer has a row falls back to everyone.
 */
export function usePersonFilter(counts: Map<string, number>) {
  const [asked, setPerson] = useState(ALL);
  const person = counts.size > 1 && counts.has(asked) ? asked : ALL;
  return { person, setPerson, offered: counts.size > 1 };
}

export function PersonFilter({
  label,
  all,
  counts,
  person,
  onChange,
  profiles,
}: {
  /** What the group chooses, for a screen reader: "Show the browsers of". */
  label: string;
  /** The first choice, with the number of rows there are in all: "All 7". */
  all: string;
  counts: Map<string, number>;
  person: string;
  onChange: (person: string) => void;
  profiles: PeopleProfiles;
}) {
  return (
    <div className="mb-3">
      <Segmented
        label={label}
        value={person}
        onChange={onChange}
        options={[
          { value: ALL, label: all },
          ...[...counts.entries()].map(([email, count]) => ({
            value: email,
            label: `${profiles[email.toLowerCase()]?.name ?? email.split('@')[0]} ${count}`,
          })),
        ]}
      />
    </div>
  );
}
