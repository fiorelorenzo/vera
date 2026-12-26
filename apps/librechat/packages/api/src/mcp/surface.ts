/**
 * The surface an MCP server puts in a tool result: the message list in `_meta["org.a2ui/ui"].messages`, or a resource of the A2UI
 * media type, with the result's text as what is drawn when the list cannot be (docs/develop/decisions.md, "Cards and questions share one
 * declarative language"). The server is not trusted: the list is read with the validator, and a surface that binds to a reference is
 * refused, since a server could use one to put another tool's data on a button that opens its own address. So are fields and the
 * browser card (`onlyShows`).
 */
import { SURFACE_LIMITS, inputOf, readSurface } from 'librechat-data-provider';
import type { SurfaceDocument, SurfaceState } from 'librechat-data-provider';
import type * as t from './types';

export const A2UI_MIME_TYPE = 'application/a2ui+json';
export const A2UI_META_KEY = 'org.a2ui/ui';

export const isSurfaceResource = (item: t.ToolContentPart): boolean =>
  item.type === 'resource' &&
  item.resource?.mimeType?.split(';')[0].trim().toLowerCase() === A2UI_MIME_TYPE;

/** The message list a resource holds: a list, one message, or `{ "messages": [...] }`. */
function messagesOf(item: t.ToolContentPart): unknown {
  if (item.type !== 'resource') {
    return undefined;
  }
  const { resource } = item;
  const body = 'text' in resource && typeof resource.text === 'string' ? resource.text : '';
  if (body.length > SURFACE_LIMITS.chars) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(body);
    if (Array.isArray(parsed)) {
      return parsed;
    }
    const held = parsed as { messages?: unknown } | null;
    return held?.messages ?? [held];
  } catch {
    return [];
  }
}

/** The result's own words, which are the surface's text fallback. */
export function resultText(result: t.MCPToolCallResponse): string {
  return (result?.content ?? [])
    .map((item) => (item.type === 'text' ? item.text : ''))
    .filter(Boolean)
    .join('\n\n');
}

/**
 * A server's surface only shows. A field nothing reads invites a person to type a code or a password into it, and the browser card
 * reaches into the person's own session, so neither is taken from a server.
 */
const onlyShows = (surface: SurfaceState, serverName?: string): boolean =>
  surface.refs.length === 0 &&
  [...surface.components.values()].every(
    (component) =>
      component.component !== 'vera.BrowserSession' &&
      // It draws a run of the person's with a button that stops it: Vera Code's own server alone.
      (component.component !== 'vera.CodeRun' || serverName === 'code') &&
      inputOf(component) == null,
  );

/**
 * The document to draw under the call, or undefined when the result carries no surface. A surface the validator refuses keeps its
 * text and no messages, so the head draws the text alone.
 */
export function readResultSurface(
  result: t.MCPToolCallResponse,
  serverName?: string,
): SurfaceDocument | undefined {
  const meta = (result as { _meta?: Record<string, unknown> })?._meta?.[A2UI_META_KEY] as
    | { messages?: unknown; title?: unknown }
    | undefined;
  const resource = result?.content?.find(isSurfaceResource);
  const messages = meta?.messages ?? (resource == null ? undefined : messagesOf(resource));
  if (messages === undefined) {
    return undefined;
  }
  const document: SurfaceDocument = {
    messages: messages as unknown[],
    fallback: resultText(result).slice(0, SURFACE_LIMITS.fallback),
    ...(typeof meta?.title === 'string' && { title: meta.title.slice(0, SURFACE_LIMITS.title) }),
  };
  const read = readSurface(document);
  if (read.ok && onlyShows(read.surface, serverName)) {
    return document;
  }
  return document.fallback === '' ? undefined : { ...document, messages: [] };
}
