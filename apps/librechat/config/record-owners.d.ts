/** TENANT-ONLY. The types of `record-owners.js`, for the packages that read it. */
export interface OwnedCollection {
  readonly field: string;
  readonly holds: string;
  readonly why: string;
  readonly grant?: string;
}

export const PERSON: Readonly<Record<string, OwnedCollection>>;
export const SHARED: Readonly<Record<string, OwnedCollection>>;
export const TEAM: Readonly<Record<string, string>>;
export const INSTALLATION: Readonly<Record<string, string>>;
