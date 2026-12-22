/** TENANT-ONLY. What every component of a drawn surface reads: the surface, its data, what the person typed and what a press does. */
import { createContext, useContext } from 'react';
import type {
  InputValue,
  SurfaceComponent,
  SurfaceInput,
  SurfaceState,
} from 'librechat-data-provider';

export interface SurfacePictures {
  /** The tool call whose result holds the surface. */
  call: string;
  /** The turn is still running, so the head has not stored the result yet: a picture waits. */
  pending: boolean;
}

export interface SurfaceContextValue {
  surface: SurfaceState;
  data: unknown;
  local: Readonly<Record<string, InputValue>>;
  /** The conversation the surface is drawn in, which is what its pictures are asked for. */
  conversationId: string | undefined;
  /** The call a surface came back from, which its written addresses are asked for under; see `SurfaceViewProps`. */
  pictures: SurfacePictures | undefined;
  /** A prefix for the ids and input names of this surface, unique on the page. */
  idPrefix: string;
  /** The sites whose pictures the person asked to see in this card. */
  shownSites: ReadonlySet<string>;
  showSite: (host: string) => void;
  /** Nothing can be changed or pressed any more: the card was decided. */
  locked: boolean;
  /** The key of the button that was pressed, and whether its answer is still on its way. */
  pressedKey: string | null;
  busy: boolean;
  setInput: (input: SurfaceInput, value: InputValue) => void;
  /** Whether this button can do anything here. */
  pressable: (component: SurfaceComponent, scope: string) => boolean;
  press: (component: SurfaceComponent, scope: string) => void;
  /** The id of the block that writes out the call a button asks for, when the surface writes its calls out. */
  callId: (key: string) => string | undefined;
}

export const SurfaceContext = createContext<SurfaceContextValue | null>(null);

/** Under a button or a hidden component: text is plain words, and nothing there can be focused or pressed. */
export const InertContext = createContext(false);

export function useSurface(): SurfaceContextValue {
  const value = useContext(SurfaceContext);
  if (value == null) {
    throw new Error('A surface component is drawn inside a surface');
  }
  return value;
}

export interface NodeProps {
  component: SurfaceComponent;
  /** The template item this instance is drawn for, `''` outside one. */
  scope: string;
}

/** The choice a selectable gallery offers its previews. */
export interface GalleryChoice {
  name: string;
  multiple: boolean;
  selected: readonly string[];
  choose: (value: string) => void;
}

export const GalleryContext = createContext<GalleryChoice | null>(null);
