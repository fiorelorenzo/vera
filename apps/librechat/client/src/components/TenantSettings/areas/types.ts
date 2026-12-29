import type { Staged, ToolCatalog } from '../ops';
import type { Path, SchemaNode, SettingsState } from '../types';

/** What the shell hands every area: the service's answers, the staged edits and the ways to change them. */
export type AreaProps = {
  schema: SchemaNode;
  state: SettingsState;
  staged: Staged;
  lang: string;
  /** Holds `settings.write`. Credentials and roles have capabilities of their own, read from `state.capabilities`. */
  canWrite: boolean;
  catalog: ToolCatalog;
  /** Stage an edit; nothing is sent until the person reviews and saves. */
  onChange: (path: Path, value: unknown) => void;
  onFile: (updater: (staged: Staged) => Staged) => void;
  /** A dialog that saved at once hands the shell the job to show the status of. */
  onJob: (id: string) => void;
  /** The part of the area to scroll to: an old address (`?area=usage`) opens the merged Models area on its spend table. */
  section?: string;
  /** The tab to open: an old address (`?area=browsers`) opens the Connections area on that tab, which is otherwise the one `?tab=` names. */
  tab?: string;
  /** With one builder, the Agents page, there is no choice of where agents are made (`access.agents` is ignored). */
  oneBuilder?: boolean;
};
