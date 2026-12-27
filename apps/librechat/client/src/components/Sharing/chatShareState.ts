import { atom } from 'recoil';

/** The conversation whose "who sees it" panel is open: the header's button and the menu entries open the same one. */
export const chatShareOpenState = atom<string | null>({ key: 'chatShareOpen', default: null });
