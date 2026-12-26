import { Outlet } from 'react-router-dom';
import { Button } from '@librechat/client';
import { useAuthContext } from '~/hooks/AuthContext';
import { useLocalize } from '~/hooks';

/**
 * TENANT-ONLY (`docs/administer/multi-user.md`, "Guests"). The frame of a guest's own pages: a bar with the address it is signed in as and Sign out, and the page under it. A guest
 * has none of the app's layout (no sidebar, no history, no settings): nothing there is its own.
 */
export default function GuestShell() {
  const localize = useLocalize();
  const { user, logout } = useAuthContext();
  return (
    <div className="bg-surface-primary text-text-primary flex min-h-screen flex-col">
      <header className="border-border-light flex min-h-14 items-center justify-between gap-3 border-b px-4 md:px-6">
        <span
          data-testid="guest-bar-email"
          className="text-text-secondary min-w-0 truncate text-sm"
        >
          {user?.email}
        </span>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          onClick={() => logout()}
          data-testid="guest-sign-out"
        >
          {localize('com_nav_log_out')}
        </Button>
      </header>
      <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col px-4 py-6 md:px-6">
        <Outlet />
      </main>
    </div>
  );
}
