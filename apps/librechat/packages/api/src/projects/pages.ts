/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The pages a project chat carries (`features.projects`): the brief, the current status and an index of the other pages, composed
 * and capped by the projects service. This package cannot sign the person's identity, so the api registers the one provider at
 * startup, as it does for the tenant placeholders; with none registered a project chat carries its instructions alone.
 */
import { Constants } from 'librechat-data-provider';
import { logger } from '@librechat/data-schemas';
import type { IUser } from '@librechat/data-schemas';
import type { AgentToolOptions } from 'librechat-data-provider';
import { getSafeErrorMetadata } from '../utils/errors';

export interface ProjectPagesRequest {
  projectId: string;
  user?: Partial<IUser>;
  /** The agent the block is for: a client voice reads only the projects bound to it. */
  agentId?: string;
  /** Whether that agent holds the project tools, which the block then names. */
  tools?: boolean;
}

export type ProjectPagesProvider = (request: ProjectPagesRequest) => Promise<string>;

let provider: ProjectPagesProvider | undefined;

/** A tool of the server that acts on project pages. */
export const isProjectTool = (name: string): boolean =>
  name.endsWith(`${Constants.mcp_delimiter}projects`);

/**
 * An agent's tool options in a chat of a project: the project tools it holds are loaded from the first turn, where elsewhere they
 * wait behind tool search. Its options are returned as they are where the installation keeps no pages or it holds none of the tools.
 */
export function loadProjectTools(
  tools: readonly string[] | undefined,
  options: AgentToolOptions | undefined,
): AgentToolOptions | undefined {
  const held = provider == null ? [] : (tools ?? []).filter(isProjectTool);
  if (held.length === 0) {
    return options;
  }
  const loaded: AgentToolOptions = { ...options };
  for (const name of held) {
    loaded[name] = { ...loaded[name], defer_loading: false };
  }
  return loaded;
}

export function setProjectPagesProvider(fn?: ProjectPagesProvider): void {
  provider = fn;
}

/** The block for this turn, or '' when there is none or it cannot be had: a turn never fails for want of pages. */
export async function getProjectPages(request: ProjectPagesRequest): Promise<string> {
  if (provider == null) {
    return '';
  }
  try {
    return await provider(request);
  } catch (error) {
    logger.warn('[projects] The project pages could not be read', getSafeErrorMetadata(error));
    return '';
  }
}
