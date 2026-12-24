import type { TranslationKeys } from '~/hooks';
import type { Directory } from './directory';
import type { Destination } from './model';

type Localize = (key: TranslationKeys) => string;

/** A computer is a destination of its own only when there is another to tell it from: with one, it is just "coding tools". */
const listed = (directory: Directory) => (directory.machines.length > 1 ? directory.machines : []);

/** Where a person may filter the skills by: `DestinationSelect` offers these on the page and in the side panel. */
export function destinationOptions(
  localize: Localize,
  directory: Directory,
): Array<{ value: Destination; label: string }> {
  return [
    { value: 'everywhere', label: localize('com_skills_filter_dest_everywhere') },
    { value: 'voices', label: localize('com_skills_filter_dest_voices') },
    { value: 'agents', label: localize('com_skills_filter_dest_agents') },
    ...listed(directory).map((machine) => ({
      value: `machine:${machine.id}` as const,
      label: machine.name,
    })),
  ];
}

/** The filter in force: a chosen computer that is no longer offered reads as the coding tools. */
export function shownDestination(chosen: Destination, directory: Directory): Destination {
  if (!chosen.startsWith('machine:') || !directory.ready) {
    return chosen;
  }
  return listed(directory).some((machine) => chosen === `machine:${machine.id}`)
    ? chosen
    : 'agents';
}
