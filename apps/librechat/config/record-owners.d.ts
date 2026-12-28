/** TENANT-ONLY. The types of `record-owners.js`, for the packages that read it. */
export interface OwnedCollection {
  readonly field: string;
  readonly holds: string;
  readonly why: string;
  readonly grant?: string;
  /** Of a team's record, the field that names the person the row is about. */
  readonly member?: string;
}

export const PERSON: Readonly<Record<string, OwnedCollection>>;
export const SHARED: Readonly<Record<string, OwnedCollection>>;
export const TEAM: Readonly<Record<string, OwnedCollection | string>>;
export const INSTALLATION: Readonly<Record<string, string>>;
