import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuthContext } from '~/hooks/AuthContext';

/** The head's built-in role of a guest from outside the installation (`SystemRoles.GUEST`). */
export const GUEST_ROLE = 'GUEST';

/**
 * TENANT-ONLY (`docs/administer/multi-user.md`, "Guests"). Keeps a guest out of the app's own layout: the head answers a guest 403 on every route but the few that read what was
 * shared with it, and the app's layout reads many others the moment it opens. A guest is sent to its own page instead, an artifact it opened by the address the share
 * dialog copies (`/artifacts/<slug>`) to the same artifact on that page. Everyone else is shown the app as it is.
 */
export default function GuestGuard({ children }: { children: ReactNode }) {
  const { user } = useAuthContext();
  const { pathname } = useLocation();
  if (user?.role !== GUEST_ROLE) {
    return <>{children}</>;
  }
  const artifact = /^\/artifacts\/([^/]+)\/?$/.exec(pathname);
  return <Navigate to={artifact ? `/guest/artifacts/${artifact[1]}` : '/guest'} replace />;
}
