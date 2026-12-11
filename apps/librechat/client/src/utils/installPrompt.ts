/**
 * The browser offers to install the app once, early, as `beforeinstallprompt`; a settings page opened later would never see it. This module is
 * imported at start-up (main.jsx) to keep the event until a button asks for it.
 */
type InstallEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
};

let held: InstallEvent | null = null;
const listeners = new Set<() => void>();
const tell = () => listeners.forEach((listener) => listener());

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    held = event as InstallEvent;
    tell();
  });
  window.addEventListener('appinstalled', () => {
    held = null;
    tell();
  });
}

export const installPromptAvailable = () => held !== null;

export function subscribeInstallPrompt(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Shows the browser's install dialog; the event can be used once. */
export async function askInstall(): Promise<void> {
  const event = held;
  if (event === null) {
    return;
  }
  held = null;
  tell();
  await event.prompt();
  await event.userChoice;
}
