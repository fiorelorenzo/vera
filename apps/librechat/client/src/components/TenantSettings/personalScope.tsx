import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';

/**
 * Whether the Settings pieces below are drawn for a person's own connections (the Connections page) rather than for an administrator
 * (the Settings area). The wizards, the row, the dialogs and the hooks are the same ones; in this scope they call the person's routes
 * (`/connections/...`), send no operation on a voice (the service mounts a connector a person adds on their own voices) and never ask
 * "who uses it". Without a provider the scope is off: Settings is unchanged.
 */
const PersonalContext = createContext(false);

export function PersonalScope({ children }: { children: ReactNode }) {
  return <PersonalContext.Provider value>{children}</PersonalContext.Provider>;
}

export const usePersonalScope = (): boolean => useContext(PersonalContext);
