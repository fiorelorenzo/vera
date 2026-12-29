import { parseJsonField } from '@librechat/chat';
import { ContentTypes } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';

/** TENANT-ONLY. A page of the guide as the product's two skills carry it (`src/services/skills/guide.mjs`). */
const REFERENCE =
  /^(?:skills\/)?(how-vera-works|administering-vera)\/references\/(?:en|it)-([a-z0-9-]+)\.md$/;

/** The head begins a file it read with its name, then the lines numbered. An error, a stopped call or a range past the end has no numbered line. */
const RETURNED_LINE = /^File: .*\n\n *\d+ \| /;

type ReadCall = { name?: string; args?: string | Record<string, unknown>; output?: string };

/**
 * The pages of the guide an answer read, in the order first read: its `read_file` calls of a guide reference that came back
 * with the text. What the answer says about them is not looked at, so a model cannot name a page it never opened.
 */
export function guidePagesRead(
  content: Array<TMessageContentParts | undefined> | undefined,
): string[] {
  const pages: string[] = [];
  for (const part of content ?? []) {
    if (part?.type !== ContentTypes.TOOL_CALL) {
      continue;
    }
    const call = part[ContentTypes.TOOL_CALL] as ReadCall | undefined;
    /* A read of only part of the page counts: the answer did come from it. */
    if (call?.name !== 'read_file' || !RETURNED_LINE.test(call.output ?? '')) {
      continue;
    }
    const path = parseJsonField(call.args, 'path') || parseJsonField(call.args, 'file_path');
    const found = REFERENCE.exec(path);
    if (!found) {
      continue;
    }
    const id = `${found[1] === 'how-vera-works' ? 'use' : 'administer'}/${found[2]}`;
    if (!pages.includes(id)) {
      pages.push(id);
    }
  }
  return pages;
}
