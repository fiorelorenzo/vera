import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useMachines } from '~/components/Connections/machines/api';
import { voiceLabel } from '~/components/TenantSettings/labels';
import { useLocalize } from '~/hooks';
import { useLibrary, useVoiceLabels } from './api';

export type Directory = {
  /** The names are known: the voices' and the machines' have been read (or could not be, and the ids stand in). */
  ready: boolean;
  /** The voices a person may give a skill to, with the names they read. */
  voices: Array<{ id: string; label: string }>;
  /** The person's connected computers: where their coding tools run. */
  machines: Array<{ id: string; name: string }>;
  /** `machines` is the list as last read, so an id that is not in it is a disconnected computer's. False where it was never read. */
  machinesKnown: boolean;
  voiceName: (id: string) => string;
  /** A connected computer's name; one that is not connected is said to be so, never by its id. */
  machineName: (id: string) => string;
};

/** Machines that share a name are told apart by their host name, else by their id. */
export function namedApart(
  machines: Array<{ id: string; name: string; hostname?: string | null }>,
): Array<{ id: string; name: string }> {
  return machines.map(({ id, name, hostname }) => {
    const twins = machines.filter((other) => other.name === name);
    if (twins.length === 1) {
      return { id, name };
    }
    const hostTells =
      !!hostname && twins.filter((other) => other.hostname === hostname).length === 1;
    return { id, name: `${name} (${hostTells ? hostname : id})` };
  });
}

/**
 * The names the Skills page speaks in: the voices (the Connections state's, else the ids the library lists) and the person's machines
 * (a disconnected one is gone). Read once for every row, the audience box and the rules view.
 */
export function useDirectory(): Directory {
  const { i18n } = useTranslation();
  const localize = useLocalize();
  const lang = i18n?.language ?? 'en';
  const library = useLibrary();
  const enabled = library.isSuccess;
  const labelled = useVoiceLabels(enabled);
  const machines = useMachines(enabled);
  // Nothing is said by name until the library and, where it is on, the names are read: no id shows for a moment where a name will.
  const ready =
    !library.isLoading &&
    (!enabled || (labelled.status !== 'loading' && machines.status !== 'loading'));

  return useMemo(() => {
    const labels = (labelled.data ?? []).map((voice) => ({
      id: String(voice.id),
      label: voiceLabel(voice, lang),
    }));
    const voices =
      labels.length > 0 ? labels : (library.data?.voices ?? []).map((id) => ({ id, label: id }));
    const machineList = namedApart(
      (machines.data?.machines ?? []).filter((machine) => machine.revokedAt == null),
    );
    return {
      ready,
      voices,
      machines: machineList,
      // A failed refresh keeps the list on screen: what it lacks must stay visible as disconnected, never be written unseen.
      machinesKnown: machines.data !== undefined,
      voiceName: (id: string) => voices.find((voice) => voice.id === id)?.label ?? id,
      machineName: (id: string) =>
        machineList.find((machine) => machine.id === id)?.name ??
        localize(
          machines.data ? 'com_skills_computer_disconnected' : 'com_skills_computer_unnamed',
        ),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `localize` changes with `lang`
  }, [labelled.data, library.data, machines.data, ready, lang]);
}
