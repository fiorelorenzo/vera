/**
 * A surface as it is stored and handed to the renderer: the message list, the text to draw when the list cannot be, and the title the
 * card is headed with. Read the same way by the server (which refuses a bad one) and the head (which draws the fallback).
 */
import { SURFACE_LIMITS } from './catalog';
import { isObject } from './data';
import { reduceSurfaces } from './validate';
import type { SurfaceError, SurfaceState } from './validate';

export interface SurfaceDocument {
  messages: unknown[];
  fallback: string;
  title?: string;
}

export type ReadSurface =
  | { ok: true; surface: SurfaceState; title: string; fallback: string }
  | { ok: false; error: SurfaceError; title: string; fallback: string };

export function readSurface(document: unknown): ReadSurface {
  const held = isObject(document) ? document : {};
  const fallback =
    typeof held.fallback === 'string' ? held.fallback.slice(0, SURFACE_LIMITS.fallback) : '';
  const title = typeof held.title === 'string' ? held.title.slice(0, SURFACE_LIMITS.title) : '';
  const refuse = (message: string): ReadSurface => ({
    ok: false,
    error: { code: 'VALIDATION_FAILED', path: '', message, surfaceId: '' },
    title,
    fallback,
  });
  const reduced = reduceSurfaces(held.messages);
  if (!reduced.ok) {
    return { ok: false, error: reduced.error, title, fallback };
  }
  if (reduced.surfaces.size !== 1) {
    return refuse('a document holds exactly one surface');
  }
  const [surface] = reduced.surfaces.values();
  return { ok: true, surface, title, fallback };
}
