/** The text being edited and the version it started from. */
export type Draft = { text: string; base: string };

/**
 * Unsaved text outlives its editor: opening another page, changing tab or turning the phone unmounts it, and coming back finds the
 * draft. Kept for the life of the tab, by person, project and page.
 */
export const drafts = new Map<string, Draft>();
