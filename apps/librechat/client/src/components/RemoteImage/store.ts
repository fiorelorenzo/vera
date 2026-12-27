import { createContext } from 'react';
import { atom, useAtom } from 'jotai';

/**
 * What the person has pressed to load, for as long as the page is open and never stored: each picture by its exact
 * address, each diagram by its exact source. Never by site: the next address of a site is asked again.
 */
const pressedAtom = atom<ReadonlySet<string>>(new Set<string>());

export function usePressed(key: string): [boolean, () => void] {
  const [pressed, setPressed] = useAtom(pressedAtom);
  return [pressed.has(key), () => setPressed((before) => new Set(before).add(key))];
}

/** Set over a held diagram the person pressed to draw: mermaid's lock on what a diagram configures is lifted for it. */
export const PressedDiagramContext = createContext(false);
