import { useCallback, useState, useSyncExternalStore } from 'react';
import { subscribeToPush } from '~/hooks/useTenantInbox';
import { askInstall, installPromptAvailable, subscribeInstallPrompt } from '~/utils/installPrompt';

/**
 * How Vera reaches this device (LOR-1046): what the browser says about notifications and whether the app is installed. The state is read from the
 * browser, never remembered, so it is true after the person changes it in the browser's own settings and reloads.
 *
 * - `unsupported`: this browser has no notifications at all;
 * - `needs-install`: an iPhone or iPad, where web push exists only for an app on the Home screen;
 * - `default`, `asking`, `granted`, `denied`: the browser's permission, `asking` while its dialog is open.
 */
export type ReachState =
  | 'unsupported'
  | 'needs-install'
  | 'default'
  | 'asking'
  | 'granted'
  | 'denied';

export type Platform = 'ios' | 'android' | 'other';

export function detectPlatform(nav: Pick<Navigator, 'userAgent' | 'maxTouchPoints'>): Platform {
  if (
    /iPhone|iPad|iPod/.test(nav.userAgent) ||
    (/Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1)
  ) {
    return 'ios';
  }
  return /Android/.test(nav.userAgent) ? 'android' : 'other';
}

export function isInstalled(): boolean {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches === true ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

export function reachState(
  platform: Platform,
  installed: boolean,
  permission: NotificationPermission | 'unsupported',
  asking: boolean,
): ReachState {
  if (platform === 'ios' && !installed) {
    return 'needs-install';
  }
  if (permission === 'unsupported') {
    return 'unsupported';
  }
  if (permission === 'default' && asking) {
    return 'asking';
  }
  return permission;
}

const permissionNow = (): NotificationPermission | 'unsupported' =>
  typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;

export default function useDeviceReach(token: string | undefined) {
  const [permission, setPermission] = useState(permissionNow);
  const [asking, setAsking] = useState(false);
  const canInstall = useSyncExternalStore(subscribeInstallPrompt, installPromptAvailable);
  const platform = detectPlatform(navigator);
  const installed = isInstalled();

  const ask = useCallback(async () => {
    if (typeof Notification === 'undefined') {
      return;
    }
    setAsking(true);
    try {
      const answer = await Notification.requestPermission();
      setPermission(answer);
      if (answer === 'granted' && token != null) {
        void subscribeToPush(token);
      }
    } finally {
      setAsking(false);
    }
  }, [token]);

  const sendTest = useCallback(async (title: string, body: string) => {
    const registration = await navigator.serviceWorker?.ready;
    await registration?.showNotification(title, { body });
  }, []);

  return {
    state: reachState(platform, installed, permission, asking),
    platform,
    installed,
    canInstall,
    ask,
    sendTest,
    install: askInstall,
  };
}
