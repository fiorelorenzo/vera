/**
 * TENANT-ONLY. The text of the toast a message written into another conversation raises
 * (`hooks/useTenantInbox.ts`).
 */
import type { LocalizeFunction } from '~/common';

const PREVIEW_MAX = 140;
const TITLE_MAX = 60;

/** Cuts at a word, with an ellipsis, when `text` is longer than `max`. */
function clip(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** The text a person would read in the chat, without the markup that wrote it: fences, code spans,
 * emphasis, headings and quotes lose their marks, a link keeps its words, line breaks (and the
 * bullet that starts a list line) become separators. */
function plainText(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n?/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`+/g, '')
    .replace(/\*\*|~~/g, '')
    .replace(/\*(?=\S)|(?<=\S)\*/g, '')
    .replace(/(^|\s)_(?=\S)|(?<=\S)_(?=\s|$)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}|>)\s+/gm, '')
    .replace(/\s*\n+\s*(?:(?:•|[-*])\s+)?/g, ' · ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The toast for a message that landed in another conversation: where it landed (the conversation's
 * title, when it has one) and a short plain preview. The sender's id and the chat's markup are for
 * the chat line, not for a toast. */
export function toastLine(
  event: { title: string | null; text: string; preview?: string },
  localize: LocalizeFunction,
): string {
  const preview = clip(plainText(event.preview || event.text), PREVIEW_MAX);
  const title = event.title?.trim();
  return title
    ? localize('com_toast_inbox_titled', { 0: clip(plainText(title), TITLE_MAX), 1: preview })
    : localize('com_toast_inbox_untitled', { 0: preview });
}
