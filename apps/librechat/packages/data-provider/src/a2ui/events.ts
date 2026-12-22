/** The renderer-to-agent messages of the subset: `action` (a person pressed something) and `error` (a surface was refused). Pure. */
import { A2UI_VERSION, SURFACE_ACTIONS } from './catalog';
import type { SurfaceActionName } from './catalog';
import type { SurfaceComponent, SurfaceError } from './validate';
import { displayText, isObject, resolveDeep, resolveValue } from './data';

export interface SurfaceActionMessage {
  version: typeof A2UI_VERSION;
  action: {
    name: SurfaceActionName;
    surfaceId: string;
    sourceComponentId: string;
    timestamp: string;
    context: Record<string, unknown>;
    userMessage?: string;
  };
}

export interface SurfaceErrorMessage {
  version: typeof A2UI_VERSION;
  error: SurfaceError;
}

export interface PressedAction {
  name: SurfaceActionName;
  context: Record<string, unknown>;
  userMessage?: string;
}

/** What a validated component's `action` asks for, with its bindings read from the data model; null when it has none. */
export function readAction(
  component: Pick<SurfaceComponent, 'action'>,
  data: unknown,
  scope = '',
): PressedAction | null {
  const event = isObject(component.action) ? component.action.event : undefined;
  if (!isObject(event) || !(SURFACE_ACTIONS as readonly unknown[]).includes(event.name)) {
    return null;
  }
  const context = resolveDeep(event.context ?? {}, data, scope);
  const userMessage = displayText(resolveValue(event.userMessage, data, scope));
  return {
    name: event.name as SurfaceActionName,
    context: isObject(context) ? context : {},
    ...(userMessage !== '' && { userMessage }),
  };
}

export function actionMessage(
  surfaceId: string,
  sourceComponentId: string,
  pressed: PressedAction,
  at: Date,
): SurfaceActionMessage {
  return {
    version: A2UI_VERSION,
    action: { ...pressed, surfaceId, sourceComponentId, timestamp: at.toISOString() },
  };
}

export function errorMessage(error: SurfaceError): SurfaceErrorMessage {
  return { version: A2UI_VERSION, error };
}
