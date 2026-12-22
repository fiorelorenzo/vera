/**
 * Shared, pure helpers for the tool-result cards. A tool result is untrusted text: a hostile
 * or merely sloppy server controls every character of it. Nothing here builds markup; every
 * string it returns is meant to be handed to React as a text child, and every URL it returns
 * has passed a scheme and host allowlist.
 */

import { MAX_CARD_OUTPUT_CHARS } from 'librechat-data-provider';

/** A result larger than this is not parsed at all (the raw output block still shows it). */
export const MAX_OUTPUT_CHARS = MAX_CARD_OUTPUT_CHARS;
/** Rows drawn per card; the rest are counted, never drawn. */
export const MAX_ROWS = 25;

export const MAX_TITLE_CHARS = 160;
export const MAX_FIELD_CHARS = 64;
export const MAX_URL_CHARS = 2048;

/**
 * Control, bidi, zero-width and format characters. They are replaced by a space (never dropped
 * silently, so a word cannot be glued together to hide what is between its halves) and runs of
 * whitespace are then collapsed.
 */
const INVISIBLE =
  // eslint-disable-next-line no-control-regex, no-misleading-character-class
  /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0\uFFF9-\uFFFC]/g;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Normalises a string field for display: bounded before any regex runs (so a 10 MB title costs
 * the same as a long one), invisible characters replaced, whitespace collapsed, cut at `max`
 * UTF-16 units without splitting a surrogate pair, and an ellipsis marking the cut.
 */
export function cleanText(value: unknown, max: number = MAX_FIELD_CHARS): string {
  if (typeof value !== 'string') {
    return '';
  }
  const bounded = value.length > max * 4 ? value.slice(0, max * 4) : value;
  const flat = bounded.replace(INVISIBLE, ' ').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) {
    return flat;
  }
  let end = Math.max(0, max - 1);
  const last = flat.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return `${flat.slice(0, end).trimEnd()}\u2026`;
}

/**
 * A link is drawn only when it is an https URL with no credentials, no explicit port, on a host
 * the caller allows (and, optionally, a path the caller allows). The normalised `href` is what
 * is returned, never the raw string. Anything else yields `undefined` and the caller renders
 * the text unlinked.
 */
export function safeHttpsUrl(raw: unknown, allow: (url: URL) => boolean): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL_CHARS) {
    return undefined;
  }
  // A URL parser silently drops tabs and newlines; refuse them so what is checked is what is stored.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007F-\u009F\\]/.test(raw)) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    !allow(url)
  ) {
    return undefined;
  }
  return url.href;
}

/**
 * Turns the stored output of a tool call into the one string a parser reads. MCP text results
 * arrive either as the text itself or as a JSON array of content blocks; an array carrying
 * anything but text blocks is not a result any card understands.
 */
export function extractResultText(output: unknown): string | null {
  if (typeof output !== 'string' || output.length === 0 || output.length > MAX_OUTPUT_CHARS) {
    return null;
  }
  const trimmed = output.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.startsWith('[{') && trimmed.includes('"type"')) {
    try {
      const blocks: unknown = JSON.parse(trimmed);
      if (Array.isArray(blocks) && blocks.length > 0) {
        const texts: string[] = [];
        for (const block of blocks) {
          if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') {
            return null;
          }
          texts.push(block.text);
        }
        return texts.join('\n').trim() || null;
      }
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

/** `JSON.parse` that reports a failure as `undefined` instead of throwing. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Epoch milliseconds of an ISO-8601 timestamp with an offset, or `undefined`. */
export function parseIsoInstant(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length > 40) {
    return undefined;
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return undefined;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** A Stripe or other unix timestamp in seconds, as epoch milliseconds, within a sane window. */
export function parseUnixSeconds(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 4_102_444_800) {
    return undefined;
  }
  return value * 1000;
}
