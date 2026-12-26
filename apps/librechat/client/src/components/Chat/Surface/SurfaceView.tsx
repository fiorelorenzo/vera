/**
 * TENANT-ONLY. A surface of the card language (docs/develop/decisions.md, "Cards and questions share one declarative language") drawn on the
 * card frame. The document is validated here whatever validated it before: a surface the validator refuses draws its text fallback.
 * Every string goes to React as a child, a button does only what the closed action list says, and no remote address is loaded by
 * the browser from a surface. A surface with references asks the head for their values, which are the signed-in person's own.
 */
import { useContext, useEffect, useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  Constants,
  PRESENT_SEND_ID,
  dataService,
  errorMessage,
  inputKey,
  readAction,
  readSurface,
  resolveOpenTarget,
  surfaceFits,
  surfaceValues,
  visibleText,
  walkSurface,
  withResolved,
  writePointer,
} from 'librechat-data-provider';
import type {
  InputValue,
  PressedAction,
  ReadSurface,
  SurfaceActionName,
  SurfaceComponent,
  SurfaceInput,
  SurfaceRef,
  SurfaceState,
} from 'librechat-data-provider';
import { CardFrame } from '@librechat/chat/components';
import type { CardState, CardTone } from '@librechat/chat/components';
import type { SurfaceContextValue, SurfacePictures } from './context';
import { CardErrorBoundary } from '~/components/Chat/Messages/Content/ToolResultCards/ToolResultCard';
import { SurfaceContext } from './context';
import { useLocalize } from '~/hooks';
import { ChatContext } from '~/Providers/ChatContext';
import { InlineMark } from '~/components/Loading';
import { useChangePictureSite, usePictureSites } from './sites';
import LinkedText from './addresses';
import { sendCaptionKey } from './send';
import { Node } from './Node';
import { accessibleLabel } from './layout';
import { logger } from '~/utils';

export interface SurfacePress {
  componentId: string;
  /** The words on the button. */
  label: string;
  action: PressedAction;
  /** What the person filled in, by component id (and template item). */
  values: Record<string, InputValue>;
}

export interface SurfaceViewProps {
  /** A `SurfaceDocument`, as stored: read and validated here. */
  document: unknown;
  /**
   * The values of the document's references, by target, when the host already has them. Without it the surface asks the head for
   * them, and outside a conversation it shows its fallback.
   */
  resolved?: Readonly<Record<string, unknown>>;
  /** The card's state and tone; a surface that only shows is `plain`. */
  state?: CardState;
  tone?: CardTone;
  /** The actions the host carries out, besides `open`, which the surface does itself. */
  accepts?: readonly SurfaceActionName[];
  onPress?: (press: SurfacePress) => void;
  locked?: boolean;
  busy?: boolean;
  /** Who the surface is from, written by the head above everything the document draws. */
  origin?: string;
  /** For a surface a tool result carried: its written `https` addresses are asked for under that call, so `imageHosts` applies. */
  pictures?: SurfacePictures;
  pressedKey?: string | null;
  /** Drawn at the end of the header: the state chip. */
  chip?: ReactNode;
  /** Drawn under the surface: why an answer did not go. */
  footer?: ReactNode;
  testId?: string;
}

export default function SurfaceView(props: SurfaceViewProps): ReactNode {
  const held = useContext(ChatContext)?.conversation?.conversationId;
  const conversationId = held == null || held === Constants.NEW_CONVO ? undefined : held;
  const read = useMemo(() => readSurface(props.document), [props.document]);
  if (read.ok && read.surface.refs.length > 0 && props.resolved == null && conversationId != null) {
    return (
      <ResolvingSurface
        {...props}
        read={read}
        refs={read.surface.refs}
        conversationId={conversationId}
      />
    );
  }
  return <SurfaceCard {...props} read={read} conversationId={conversationId} />;
}

type CardProps = SurfaceViewProps & {
  read: ReadSurface;
  conversationId: string | undefined;
  /** The references' values are on their way: the surface shows the loader, never half a card. */
  loading?: boolean;
};

function ResolvingSurface({
  refs,
  ...props
}: CardProps & { refs: readonly SurfaceRef[]; conversationId: string }): ReactNode {
  const { conversationId } = props;
  const { data, isInitialLoading } = useQuery({
    queryKey: ['surfaceRefs', conversationId, refs],
    queryFn: () => dataService.resolveSurfaceRefs({ conversationId, refs: [...refs] }),
    retry: 1,
    refetchOnWindowFocus: false,
  });
  return <SurfaceCard {...props} resolved={data?.values} loading={isInitialLoading} />;
}

function SurfaceCard(props: CardProps): ReactNode {
  const { read, resolved, loading = false, state = 'done', tone, testId = 'surface-card' } = props;
  const localize = useLocalize();
  const titleId = useId();
  /** The data model the surface starts from, or nothing while it cannot be drawn: refused, unresolved or grown past the caps. */
  const drawn = useMemo(() => {
    if (!read.ok || (read.surface.refs.length > 0 && resolved == null)) {
      return null;
    }
    const data = withResolved(read.surface.data, read.surface.refs, resolved ?? {});
    return surfaceFits(read.surface, data) ? { surface: read.surface, data } : null;
  }, [read, resolved]);

  useEffect(() => {
    if (!read.ok) {
      logger.warn('Surface refused', errorMessage(read.error));
    }
  }, [read]);

  const title = read.title;
  const fallback = (
    <p
      className="text-text-primary text-sm [overflow-wrap:anywhere] whitespace-pre-wrap"
      data-testid="surface-fallback"
    >
      <LinkedText text={read.fallback} />
    </p>
  );
  return (
    <CardFrame
      state={state}
      tone={tone ?? (props.state == null ? 'plain' : undefined)}
      labelledBy={titleId}
      testId={testId}
    >
      {props.origin != null && <p className="text-text-secondary mb-1 text-xs">{props.origin}</p>}
      <div className={title !== '' || props.chip != null ? 'mb-2 flex items-start gap-2' : ''}>
        <h3
          id={titleId}
          className={
            title !== ''
              ? 'text-text-primary min-w-0 flex-1 text-sm font-semibold [overflow-wrap:anywhere]'
              : 'sr-only'
          }
        >
          {title || localize('com_ui_surface_card')}
        </h3>
        {props.chip != null && <span className="ms-auto shrink-0">{props.chip}</span>}
      </div>
      {loading && (
        <p aria-busy="true" className="text-text-secondary flex items-center gap-2 text-xs">
          <InlineMark />
          {localize('com_ui_loading')}
        </p>
      )}
      {!loading && drawn == null && fallback}
      {!loading && drawn != null && (
        <CardErrorBoundary>
          {/* New values start the body again, with what they are. */}
          <SurfaceBody
            {...props}
            key={JSON.stringify(resolved ?? null)}
            surface={drawn.surface}
            initialData={drawn.data}
          />
        </CardErrorBoundary>
      )}
      {props.footer}
    </CardFrame>
  );
}

/** Under a card whose pictures the person asked to see: keep a site always shown, from the same place. */
function KeepSites({ sites }: { sites: string[] }): ReactNode {
  const localize = useLocalize();
  const { data } = usePictureSites();
  const change = useChangePictureSite();
  if (data == null) {
    return null;
  }
  return (
    <ul className="text-text-secondary mt-2 flex flex-col gap-1 text-xs">
      {sites.map((site) => (
        <li key={site} className="flex min-w-0 flex-wrap items-center gap-x-2">
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {data.sites.includes(site)
              ? localize('com_ui_surface_site_kept', { 0: site })
              : localize('com_ui_surface_site_shown', { 0: site })}
          </span>
          {!data.sites.includes(site) && (
            <button
              type="button"
              className="text-text-primary focus-visible:ring-ring-primary min-h-8 rounded-sm underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
              disabled={change.isLoading}
              onClick={() => change.mutate({ site, keep: true })}
            >
              {localize('com_ui_surface_keep_site')}
            </button>
          )}
        </li>
      ))}
      {change.isError && (
        <li role="alert" className="text-text-primary">
          {localize('com_ui_surface_site_failed')}
        </li>
      )}
    </ul>
  );
}

/**
 * The calls the surface's buttons ask for, each under its button's name, so a person sees which press asks the voice for which call.
 */
function Calls({
  surface,
  data,
  callId,
}: {
  surface: SurfaceState;
  data: unknown;
  callId: (key: string) => string;
}): ReactNode {
  const calls: Array<{ key: string; caption: string; action: PressedAction }> = [];
  walkSurface(surface, data, (component, scope) => {
    const action = component.action === undefined ? null : readAction(component, data, scope);
    if (action?.name !== 'call_tool') {
      return;
    }
    const caption =
      visibleText(surface, String(component.child), data, scope) ||
      accessibleLabel(component, data, scope) ||
      '';
    calls.push({ key: inputKey(component.id, scope), caption, action });
  });
  if (calls.length === 0) {
    return null;
  }
  return (
    <div className="mt-3 flex flex-col gap-2 text-xs" data-testid="surface-calls">
      {calls.map(({ key, caption, action }) => (
        <div key={key} id={callId(key)}>
          <div className="text-text-primary font-medium [overflow-wrap:anywhere]">
            {caption !== '' && `${caption}: `}
            {String(action.context.tool)}
          </div>
          <pre className="bg-surface-secondary text-text-secondary mt-1 overflow-x-auto rounded-md p-2 [overflow-wrap:anywhere] whitespace-pre-wrap">
            {JSON.stringify(action.context.arguments ?? {}, null, 2)}
          </pre>
        </div>
      ))}
    </div>
  );
}

function SurfaceBody({
  surface,
  initialData,
  accepts,
  onPress,
  locked = false,
  busy = false,
  pressedKey = null,
  conversationId,
  pictures,
}: CardProps & { surface: SurfaceState; initialData: unknown }): ReactNode {
  const navigate = useNavigate();
  const localize = useLocalize();
  const idPrefix = useId();
  const [data, setData] = useState<unknown>(initialData);
  const [local, setLocal] = useState<Record<string, InputValue>>({});
  const [shownSites, setShownSites] = useState<ReadonlySet<string>>(() => new Set());
  const showSite = (host: string) => setShownSites((held) => new Set(held).add(host));

  const openTarget = (action: PressedAction) => resolveOpenTarget(action.context.url);
  const pressable = (component: SurfaceComponent, scope: string): boolean => {
    const action = readAction(component, data, scope);
    if (action == null) {
      return false;
    }
    /** A link stays usable after the card was decided. */
    if (action.name === 'open') {
      return openTarget(action) != null;
    }
    return !locked && !busy && onPress != null && (accepts?.includes(action.name) ?? false);
  };

  const press = (component: SurfaceComponent, scope: string) => {
    const action = readAction(component, data, scope);
    if (action == null || !pressable(component, scope)) {
      return;
    }
    if (action.name === 'open') {
      const target = openTarget(action);
      if (target?.kind === 'path') {
        navigate(target.href);
      } else if (target != null) {
        window.open(target.href, '_blank', 'noopener,noreferrer');
      }
      return;
    }
    onPress?.({
      componentId: inputKey(component.id, scope),
      label:
        component.id === PRESENT_SEND_ID
          ? localize(sendCaptionKey(surface))
          : visibleText(surface, String(component.child), data, scope) ||
            (accessibleLabel(component, data, scope) ?? ''),
      action,
      values: surfaceValues(surface, data, local),
    });
  };

  const setInput = (input: SurfaceInput, value: InputValue) => {
    if (input.pointer != null) {
      /** The drawing budget holds for typed data too: an edit that would pass it is not taken. */
      setData((held: unknown) => {
        const next = writePointer(held, input.pointer as string, value);
        return surfaceFits(surface, next) ? next : held;
      });
      return;
    }
    setLocal((held) => ({ ...held, [input.key]: value }));
  };

  const writesCalls = accepts?.includes('call_tool') === true;
  /** A data key may hold a space, which would split the id a button points at. */
  const blockId = (key: string) => `${idPrefix}-call-${key.replace(/\s/g, '_')}`;

  const context: SurfaceContextValue = {
    surface,
    data,
    local,
    conversationId,
    pictures,
    idPrefix,
    shownSites,
    showSite,
    locked,
    busy,
    pressedKey,
    setInput,
    pressable,
    press,
    callId: (key) => (writesCalls ? blockId(key) : undefined),
  };
  const root = surface.components.get('root');
  /** The surface is a card already: a `Card` at its root draws its child and no second frame. */
  const start = root?.component === 'Card' ? String(root.child) : 'root';
  return (
    <SurfaceContext.Provider value={context}>
      <div className="min-w-0">
        <Node id={start} scope="" />
      </div>
      {shownSites.size > 0 && <KeepSites sites={[...shownSites]} />}
      {writesCalls && <Calls surface={surface} data={data} callId={blockId} />}
    </SurfaceContext.Provider>
  );
}
