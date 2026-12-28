/** The names of the folders at the top, the same everywhere on the page: every surface numbers the same agents the same way. */
import useAgentNames from '~/hooks/Config/useAgentNames';
import { useFolder } from './useWorkspaceFiles';

export default function useFolderNames(more: readonly string[] = []): (id: string) => string {
  const entries = useFolder('').data?.entries ?? [];
  return useAgentNames([
    ...entries.filter((entry) => entry.type === 'folder').map((entry) => entry.name),
    ...more,
  ]);
}
