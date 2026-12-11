/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * On a phone the head never raises the browser sheet by itself (the 2026-12-01 decision row): when the assistant drives a
 * browser, or a question waits there, a strip above the composer says so with the site's logo, the page's title, a small
 * live picture and the V mark drawing, and a tap opens the sheet. The strip is the panel in its small form: the picture
 * stream is open for it as for the panel, and under the same rules (`LiveBrowser`).
 */
import { useContext } from 'react';
import { useRecoilValue } from 'recoil';
import { useMediaQuery } from '@librechat/client';
import { Logo, useBrowserPalette } from '~/components/Logo';
import { MarkGlyph } from '~/components/Loading';
import { useOptionalRightPanel } from '~/components/RightPanel/RightPanelContext';
import usePresence from '~/components/RightPanel/usePresence';
import { useLocalize } from '~/hooks';
import { useBrowserPictures } from '~/hooks/useBrowserLive';
import { TRANSITION_MS } from '~/components/UnifiedSidebar/constants';
import { cn } from '~/utils';
import store from '~/store';
import { BrowserLiveContext } from './BrowserLiveContext';
import BlankTabIcon from './BlankTabIcon';
import { hostOfUrl, isBlankTab, resolveSelection } from './liveModel';

export default function BrowserStrip() {
  const live = useContext(BrowserLiveContext);
  const mode = useOptionalRightPanel()?.mode;
  const strip = useRecoilValue(store.browserStrip);
  const localize = useLocalize();
  const palette = useBrowserPalette();
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const wanted = live != null && mode === 'sheet' && strip != null && !live.open;
  const { mounted, shown } = usePresence(wanted, reduced ? 0 : TRANSITION_MS);
  const resolved = resolveSelection(
    live?.state ?? null,
    strip == null ? null : { profile: strip.profile },
  );
  const profile = resolved?.profile.name === strip?.profile ? resolved?.profile : undefined;
  const tab = profile == null ? undefined : resolved?.tab;
  const pictures = useBrowserPictures(profile?.name ?? null, tab == null ? [] : [tab], wanted);
  if (live == null || !mounted || strip == null) {
    return null;
  }
  const picture = tab == null ? undefined : pictures.get(tab.id);
  const host = tab == null ? '' : hostOfUrl(tab.url);
  let title = '';
  if (tab?.withheld != null) {
    title = localize('com_ui_browser_live_tab_hidden');
  } else if (tab != null && !isBlankTab(tab)) {
    title = tab.title || host;
  }
  const attention = strip.kind === 'attention';
  return (
    <button
      type="button"
      data-testid="browser-strip"
      data-kind={strip.kind}
      aria-label={localize(
        attention ? 'com_ui_browser_live_strip_waiting' : 'com_ui_browser_live_strip_driving',
      )}
      onClick={() => live.reveal({ profile: strip.profile })}
      className={cn(
        'bg-surface-secondary mx-3 mb-2 flex min-h-11 w-[calc(100%-1.5rem)] items-center gap-2.5 rounded-lg border p-2 text-left text-xs',
        'focus-visible:ring-ring-primary motion-safe:duration-motion-enter focus-visible:ring-2 focus-visible:outline-none motion-safe:transition-[opacity,transform]',
        attention
          ? 'border-status-warning-border text-status-warning'
          : 'border-status-info-border text-status-info',
        shown ? 'translate-y-0 opacity-100' : 'translate-y-2 opacity-0',
      )}
    >
      <MarkGlyph className="size-4" still={attention} />
      {tab != null && isBlankTab(tab) ? (
        <BlankTabIcon />
      ) : (
        <Logo
          logo={host === '' ? null : { kind: 'tab-site', profile: strip.profile, host }}
          name={host || profile?.name || strip.profile}
          hue={host || undefined}
          size="xs"
          palette={palette}
        />
      )}
      <span className="min-w-0 flex-1">
        <span className="text-text-primary block truncate font-medium">{title || host}</span>
        <span className="text-text-secondary block truncate text-[11px]">
          {localize(
            attention ? 'com_ui_browser_live_state_waiting' : 'com_ui_browser_live_state_driving',
          )}
        </span>
      </span>
      {picture != null && (
        <img
          src={picture}
          alt=""
          aria-hidden="true"
          draggable={false}
          className="border-border-light h-9 w-14 shrink-0 rounded-sm border object-cover object-top"
        />
      )}
    </button>
  );
}
