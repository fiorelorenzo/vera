/**
 * TENANT-ONLY. What an agent is called where the service only knows its id (a folder of the Files page, the author of a
 * change to a page): the label of its spec in the person's list, which the head has already given the names of their own
 * agents and of the first one. Two agents with one name are told apart; an id with no agent any more stays readable.
 */
import useIsPerson from '~/utils/person';
import { useCallback, useMemo } from 'react';
import type { TModelSpec } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { isOwnVoice } from '~/utils/ownAgents';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';

type Localize = ReturnType<typeof useLocalize>;

/** `id -> what is shown` for every agent of `specs` and every id of `ids`; `goneOwn` names an own agent that is not in the list. */
export function agentNames(
  specs: readonly Pick<TModelSpec, 'name' | 'label'>[],
  ids: readonly string[],
  localize: Localize,
  goneOwn: TranslationKeys,
): Map<string, string> {
  const labels = new Map(specs.map((spec) => [spec.name, spec.label]));
  const groups = new Map<string, string[]>();
  for (const id of [...new Set([...labels.keys(), ...ids])].sort()) {
    const name = labels.get(id) ?? (isOwnVoice(id) ? localize(goneOwn) : id);
    groups.set(name, [...(groups.get(name) ?? []), id]);
  }
  const out = new Map<string, string>();
  for (const [name, group] of groups) {
    let own = 0;
    for (const id of group) {
      if (group.length === 1) {
        out.set(id, name);
      } else if (!isOwnVoice(id)) {
        out.set(id, `${name} (${id})`);
      } else if (!labels.has(id)) {
        own += 1;
        out.set(id, own === 1 ? name : `${name} (${own})`);
      } else {
        own += 1;
        out.set(
          id,
          own === 1
            ? localize('com_workspace_agent_yours', { name })
            : localize('com_workspace_agent_yours_numbered', { name, number: own }),
        );
      }
    }
  }
  return out;
}

export default function useAgentNames(
  ids: readonly string[] = [],
  goneOwn: TranslationKeys = 'com_workspace_agent_deleted',
): (id: string) => string {
  const specs = useGetStartupConfig().data?.modelSpecs?.list;
  const localize = useLocalize();
  /* Somebody only in a team has one folder of files, `main`, which is no agent's: it reads by what it is. */
  const person = useIsPerson();
  const key = ids.join('\n');
  const names = useMemo(
    () => agentNames(specs ?? [], key === '' ? [] : key.split('\n'), localize, goneOwn),
    [specs, key, localize, goneOwn],
  );
  return useCallback(
    (id: string) =>
      person && id === 'main'
        ? localize('com_person_files_folder')
        : (names.get(id) ?? (isOwnVoice(id) ? localize(goneOwn) : id)),
    [names, person, localize, goneOwn],
  );
}
