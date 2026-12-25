/**
 * TENANT-ONLY. Under an artifact's preview card: the artifact inline, and full screen. Drawn only where the installation
 * serves the sandbox origin of MCP Apps; elsewhere the card is as it was, and opens the artifact's own page.
 *
 * It counts among the views open at once like any App view. Full screen is an entry of the history, so the phone's back
 * gesture leaves it, and while it is open the inline view is put away: one card never runs two.
 */
import { Suspense, useCallback, useEffect, useId, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Maximize2, X } from 'lucide-react';
import { Button, OGDialog, OGDialogContent, OGDialogTitle } from '@librechat/client';
import { useMCPAppsHost } from '~/Providers/MCPAppsPolicyContext';
import { MCPAppLoading } from '~/components/MCPUIResource/MCPAppFrame';
import { useIsMessagesViewReadOnly } from '~/Providers/MessagesViewContext';
import { lazyWithRecovery } from '~/lib/assets/lazy';
import { getMCPSandboxUrl } from '~/utils/mcpApps';
import { useLocalize } from '~/hooks';

const ArtifactFrame = lazyWithRecovery(() => import('./ArtifactFrame'));

const loading = (
  <div className="relative h-80 w-full">
    <MCPAppLoading centered spinner live={false} />
  </div>
);

interface HistoryState {
  artifactFullScreen?: string;
}

export default function ArtifactInline({ slug, title }: { slug: string; title: string }) {
  const localize = useLocalize();
  const location = useLocation();
  const navigate = useNavigate();
  const readOnly = useIsMessagesViewReadOnly();
  const { policy, reserveView, releaseView } = useMCPAppsHost();
  const key = useId();
  const [inline, setInline] = useState(false);
  const [atCapacity, setAtCapacity] = useState(false);
  const fullButton = useRef<HTMLButtonElement>(null);
  const state = location.state as HistoryState | null;
  const full = state?.artifactFullScreen === key;

  useEffect(() => {
    if (!inline && !full) {
      releaseView(key);
    }
  }, [inline, full, key, releaseView]);
  useEffect(() => () => releaseView(key), [key, releaseView]);

  const reserve = () => {
    const reserved = reserveView(key);
    setAtCapacity(!reserved);
    return reserved;
  };
  const toggle = () => {
    if (inline) {
      setInline(false);
    } else if (reserve()) {
      setInline(true);
    }
  };
  const openFull = () => {
    if (reserve()) {
      navigate(location, { state: { ...state, artifactFullScreen: key } });
    }
  };
  /** One step back per full screen, however often it is asked for before the history has moved: a second would leave the chat. */
  const leaving = useRef(false);
  useEffect(() => {
    leaving.current = false;
  }, [full]);
  /** Back, the same step the phone's gesture takes. */
  const leaveFull = useCallback(() => {
    if (full && !leaving.current) {
      leaving.current = true;
      navigate(-1);
    }
  }, [full, navigate]);
  const onDisplayMode = useCallback(
    (mode: string) => {
      if (mode === 'inline') {
        leaveFull();
      }
    },
    [leaveFull],
  );

  if (!policy.enabled || getMCPSandboxUrl(policy.sandboxUrl) == null || readOnly) {
    return null;
  }
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="artifact-inline">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" aria-expanded={inline} onClick={toggle}>
          {localize(inline ? 'com_ui_artifact_inline_close' : 'com_ui_artifact_inline_open')}
        </Button>
        {/* A closed card keeps to two buttons: its own and this one. */}
        {inline && (
          <Button type="button" variant="outline" size="sm" ref={fullButton} onClick={openFull}>
            <Maximize2 className="mr-1.5 size-4" aria-hidden="true" />
            {localize('com_ui_artifact_full_screen')}
          </Button>
        )}
        {atCapacity && (
          <span role="alert" className="text-text-secondary text-xs">
            {localize('com_ui_mcp_app_at_capacity')}
          </span>
        )}
      </div>
      {inline && !full && (
        <Suspense fallback={loading}>
          <ArtifactFrame slug={slug} title={title} onDisplayMode={onDisplayMode} />
        </Suspense>
      )}
      <OGDialog open={full} onOpenChange={(open) => !open && leaveFull()}>
        <OGDialogContent
          bare
          showCloseButton={false}
          aria-describedby={undefined}
          className="inset-0"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            fullButton.current?.focus();
          }}
        >
          <div className="bg-surface-primary flex h-full flex-col">
            <div className="border-border-light flex items-center gap-2 border-b px-4 py-2 md:px-6">
              <OGDialogTitle className="min-w-0 flex-1 truncate text-sm font-semibold">
                {title}
              </OGDialogTitle>
              <Button type="button" variant="ghost" size="sm" onClick={leaveFull}>
                <X className="mr-1.5 size-4" aria-hidden="true" />
                {localize('com_ui_close')}
              </Button>
            </div>
            <div className="relative min-h-0 flex-1">
              {full && (
                <Suspense fallback={loading}>
                  <ArtifactFrame slug={slug} title={title} fill onDisplayMode={onDisplayMode} />
                </Suspense>
              )}
            </div>
          </div>
        </OGDialogContent>
      </OGDialog>
    </div>
  );
}
