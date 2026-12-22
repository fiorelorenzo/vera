/** One entry of a folder, as the head's `/api/workspace/list` answers it. `modifiedAt` is null for a voice's folder that holds no file yet. */
export type WorkspaceEntry = {
  name: string;
  type: 'file' | 'folder' | 'other';
  size: number;
  modifiedAt: string | null;
  /** On a folder only: nothing is in it. */
  empty?: boolean;
};

export type WorkspaceListing = {
  /** The folder's path, empty for the top (one folder per voice). */
  path: string;
  entries: WorkspaceEntry[];
  truncated: boolean;
};

/** An item of the trash: `path` is relative to the voice's folder. */
export type TrashItem = {
  id: string;
  voice: string;
  path: string;
  deletedAt: string;
};

export type TrashListing = { items: TrashItem[] };

/** The codes the head's routes answer (`routes/workspaceFiles.js`); the page words each in the person's language. */
export type WorkspaceCode =
  | 'WORKSPACE_NOT_CONFIGURED'
  | 'WORKSPACE_UNAVAILABLE'
  | 'WORKSPACE_BUSY'
  | 'WORKSPACE_TAKEN'
  | 'WORKSPACE_NOT_FOUND'
  | 'WORKSPACE_TOO_LARGE'
  | 'WORKSPACE_REFUSED'
  | 'INVALID_WORKSPACE_PATH'
  | 'INVALID_WORKSPACE_ITEM';
