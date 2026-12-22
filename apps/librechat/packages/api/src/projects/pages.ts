/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * The pages a project chat carries (`features.projects`): the brief, the current status and an index of the other pages, composed
 * and capped by the projects service. This package cannot sign the person's identity, so the api registers the one provider at
 * startup, as it does for the tenant placeholders; with none registered a project chat carries its instructions alone.
 */
import { logger } from '@librechat/data-schemas';
import type { IUser } from '@librechat/data-schemas';
import { getSafeErrorMetadata } from '../utils/errors';

export interface ProjectPagesRequest {
  projectId: string;
  user?: Partial<IUser>;
  /** The agent the block is for: a client voice reads only the projects bound to it. */
  agentId?: string;
}

export type ProjectPagesProvider = (request: ProjectPagesRequest) => Promise<string>;

let provider: ProjectPagesProvider | undefined;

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
