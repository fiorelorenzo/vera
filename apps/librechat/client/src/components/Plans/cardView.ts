/** TENANT-ONLY. How the person has a card of a plan's tree on screen, held by the tree and kept when the card moves. */
export interface CardDraft {
  title: string;
  body: string;
  estimate: string;
}

export interface CardView {
  open: boolean;
  panel: 'edit' | 'ask' | null;
  /** The card as its editor was opened, and as typed since. */
  from?: CardDraft;
  draft?: CardDraft;
  /** The change being written to ask of the voice. */
  words: string;
}

export const CLOSED: CardView = { open: false, panel: null, words: '' };

/** Whether closing or filing now would lose something typed. */
export function isUnsaved({ panel, from, draft, words }: CardView): boolean {
  if (panel === 'edit') {
    return (
      from?.title !== draft?.title ||
      from?.body !== draft?.body ||
      from?.estimate !== draft?.estimate
    );
  }
  return panel === 'ask' && words.trim() !== '';
}
