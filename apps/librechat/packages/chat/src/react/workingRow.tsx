/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * Where the elapsed time of a working answer is drawn (LOR-1110). `MessageRow` (this package) provides it around the answer's body and footer. The
 * working row (`WorkingRow`) registers the element its line keeps for the time; while one is registered, the row's footer timer
 * draws its reading there instead of under the message, so the time appears once, on the status line. Tiny and react-only: the
 * row itself loads lazily with the activity store, the context must not.
 */
import { createContext, useContext, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

type WorkingRowSlot = {
  /** The element on the working row's line that takes the time, or null when no working row is shown. */
  slot: HTMLElement | null;
  setSlot: (element: HTMLElement | null) => void;
};

const NO_SLOT: WorkingRowSlot = { slot: null, setSlot: () => undefined };

const WorkingRowSlotContext = createContext<WorkingRowSlot>(NO_SLOT);

export function WorkingRowSlotProvider({ children }: { children: ReactNode }): JSX.Element {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const value = useMemo(() => ({ slot, setSlot }), [slot]);
  return <WorkingRowSlotContext.Provider value={value}>{children}</WorkingRowSlotContext.Provider>;
}

export const useWorkingRowSlot = (): WorkingRowSlot => useContext(WorkingRowSlotContext);
