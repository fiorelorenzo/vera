/**
 * TENANT-ONLY. A surface of the card language (docs/decisions.md, "Cards and questions share one declarative language") drawn on the
 * card frame. The document is validated here whatever validated it before: a surface the validator refuses draws its text fallback.
 * Every string goes to React as a child, a button does only what the closed action list says, and no remote address is loaded by
 * the browser from a surface.
 */
import { useEffect, useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  errorMessage,
  inputKey,
  readAction,
  readSurface,
  resolveOpenTarget,
  surfaceValues,
  walkSurface,
  writePointer,
} from 'librechat-data-provider';
import type {
  InputValue,
  PressedAction,
  SurfaceActionName,
  SurfaceComponent,
  SurfaceInput,
  SurfaceState,
} from 'librechat-data-provider';
import { CardFrame } from '@librechat/chat/components';
import type { CardState, CardTone } from '@librechat/chat/components';
import type { SurfaceContextValue } from './context';
import { CardErrorBoundary } from '~/components/Chat/Messages/Content/ToolResultCards/ToolResultCard';
import { SurfaceContext } from './context';
import { useLocalize } from '~/hooks';
import { logger } from '~/utils';
import { Node } from './Node';

export interface SurfacePress {
  componentId: string;
  action: PressedAction;
  /** What the person filled in, by component id (and template item). */
  values: Record<string, InputValue>;
}

export interface SurfaceViewProps {
  /** A `SurfaceDocument`, as stored: read and validated here. */
  document: unknown;
  /** The card's state and tone; a surface that only shows is `plain`. */
  state?: CardState;
  tone?: CardTone;
  /** The actions the host carries out, besides `open`, which the surface does itself. */
  accepts?: readonly SurfaceActionName[];
  onPress?: (press: SurfacePress) => void;
  locked?: boolean;
  busy?: boolean;
  pressedKey?: string | null;
  /** Drawn at the end of the header: the state chip. */
  chip?: ReactNode;
  /** Drawn under the surface: why an answer did not go. */
  footer?: ReactNode;
  testId?: string;
}

export default function SurfaceView(props: SurfaceViewProps): ReactNode {
  const { document, state = 'done', tone, testId = 'surface-card' } = props;
  const localize = useLocalize();
  const titleId = useId();
  const read = useMemo(() => readSurface(document), [document]);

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
      {read.fallback}
    </p>
  );
  return (
    <CardFrame
      state={state}
      tone={tone ?? (props.state == null ? 'plain' : undefined)}
      labelledBy={titleId}
      testId={testId}
    >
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
      {read.ok ? (
        <CardErrorBoundary>
          <SurfaceBody {...props} surface={read.surface} />
        </CardErrorBoundary>
      ) : (
        fallback
      )}
      {props.footer}
    </CardFrame>
  );
}

/** The calls the surface's buttons ask for, written out, so a person sees what a press would ask the voice to do. */
function Calls({ surface, data }: { surface: SurfaceState; data: unknown }): ReactNode {
  const calls: Array<{ key: string; action: PressedAction }> = [];
  walkSurface(surface.components, data, (component, scope) => {
    const action = component.action === undefined ? null : readAction(component, data, scope);
    if (action?.name === 'call_tool') {
      calls.push({ key: inputKey(component.id, scope), action });
    }
  });
  if (calls.length === 0) {
    return null;
  }
  return (
    <div className="mt-3 flex flex-col gap-2 text-xs" data-testid="surface-calls">
      {calls.map(({ key, action }) => (
        <div key={key}>
          <div className="text-text-primary font-medium [overflow-wrap:anywhere]">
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
  accepts,
  onPress,
  locked = false,
  busy = false,
  pressedKey = null,
}: SurfaceViewProps & { surface: SurfaceState }): ReactNode {
  const navigate = useNavigate();
  const idPrefix = useId();
  const [data, setData] = useState<unknown>(surface.data);
  const [local, setLocal] = useState<Record<string, InputValue>>({});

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
      action,
      values: surfaceValues(surface, data, local),
    });
  };

  const setInput = (input: SurfaceInput, value: InputValue) => {
    if (input.pointer != null) {
      setData((held: unknown) => writePointer(held, input.pointer as string, value));
      return;
    }
    setLocal((held) => ({ ...held, [input.key]: value }));
  };

  const context: SurfaceContextValue = {
    surface,
    data,
    local,
    idPrefix,
    locked,
    busy,
    pressedKey,
    setInput,
    pressable,
    press,
  };
  const root = surface.components.get('root');
  /** The surface is a card already: a `Card` at its root draws its child and no second frame. */
  const start = root?.component === 'Card' ? String(root.child) : 'root';
  return (
    <SurfaceContext.Provider value={context}>
      <div className="min-w-0">
        <Node id={start} scope="" />
      </div>
      {accepts?.includes('call_tool') === true && <Calls surface={surface} data={data} />}
    </SurfaceContext.Provider>
  );
}
