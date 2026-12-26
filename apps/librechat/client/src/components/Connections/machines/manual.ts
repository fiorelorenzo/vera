import type { Receives } from './model';

/**
 * The "set it up by hand" blocks of the wizard's second step, what the machine's client writes for omp, for a person
 * who would rather do it themselves, limited to what they chose to receive. The memory goes through this origin's relay, never to the
 * memory service. The key is never in a block: `<key>` is the machine's own key, which the machine receives when the person approves it
 * and keeps in the client's file on the machine.
 */

/**
 * Where the client keeps what it fetched, on the machine (`connect`, `docs/develop/head/machines.md`, "Machines: the client"). `current` is the
 * link it moves to each new tree in one step, so a path through it is always the tree in place.
 */
export const CLIENT_HOME = '~/.local/share/vera';
const TREE = `${CLIENT_HOME}/current`;
export const KEY_FILE = '~/.config/vera/machine.json';

export type ManualBlock = { id: 'omp'; title: string; text: string };

/** The blocks for this origin; `relay` is the head's relay path (`/api/machines/remote`, as `GET /api/machines` answers it). */
export function manualBlocks(origin: string, relay: string, receives: Receives): ManualBlock[] {
  const memory = `${origin}${relay}/memory`;
  const blocks: ManualBlock[] = [
    {
      id: 'omp',
      title: 'omp',
      text: [
        ...(receives.memory
          ? [
              '# ~/.omp/agent/config.yml',
              'memory:',
              '  backend: hindsight',
              'hindsight:',
              `  apiUrl: ${memory}`,
              '  apiToken: <key>',
              '  bankId: default',
              '  scoping: per-project-tagged',
            ]
          : []),
        ...(receives.skills ? ['skills:', '  customDirectories:', `    - ${TREE}/skills`] : []),
        ...(receives.rules ? ['', '# ~/.omp/agent/AGENTS.md', `@${TREE}/rules.md`] : []),
      ].join('\n'),
    },
  ];
  return blocks.filter((block) => block.text.trim() !== '');
}
