/**
 * Product patch (docs/develop/head/tool-files.md, "A file a tool carries inline"): a hosted WhatsApp gateway
 * (OpenWA) hands a message's media back only inside the result, as base64 in a JSON object:
 *
 *   "media":{"mimetype":"application/pdf","filename":"invoice.pdf","data":"JVBERi0x..."}
 *
 * The model got tens of kilobytes of base64 it could not read, and the owner got no file. A server
 * whose config says `inlineFiles: true` has each such object turned into a file of the conversation
 * through the same pipeline a file link takes (`mcpFileLinks.js`, `takeBuffer`): stored as the
 * requesting user's file, attached to the message, its text (document) or the picture itself read
 * back to the model. In the result text the object is rewritten in place as valid JSON with `data`
 * removed and a short `file` note in its place.
 *
 *  - Only a JSON object that is the value of a `"media"` key and carries a base64 `data` string and a
 *    `mimetype` string is touched; anything that does not parse, an `{ omitted, sizeBytes }` marker
 *    and every other part of the result stay as the server wrote them. Quotes inside a JSON string are
 *    escaped, so a message body cannot write a `"media"` key of its own.
 *  - The same size cap as a file link, and at most `MAX_FILES_PER_RESULT` files per result.
 *  - Fails closed per file: whatever goes wrong, the base64 is replaced by a note that says so.
 */
const { logger } = require('@librechat/data-schemas');
const {
  FILE_LINKS_ARTIFACT,
  MAX_FILES_PER_RESULT,
  FileLinkError,
  defaultDeps,
  fileLimits,
  takeBuffer,
} = require('./mcpFileLinks');

const MEDIA_KEY = /"media"\s*:\s*\{/g;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_NAME_LENGTH = 200;

const FAILURE_WORDS = {
  size: 'it is larger than the limit for a file here',
  type: 'its type is not one a file can have here',
  storage: 'it could not be stored',
  limit: 'a result can carry only a few files',
  other: 'it could not be processed',
};

/** What follows the id in the note of a file taken from a message: the content comes after the result. */
const INLINE_FILE_REUSE = '. Its readable content, if any, follows this result.';

/**
 * The index just past the `}` closing the object that opens at `open`, or -1 when it never closes.
 * Braces inside a JSON string do not count.
 */
function objectEnd(text, open) {
  let depth = 0;
  let inString = false;
  for (let i = open; i < text.length; i++) {
    const char = text.charCodeAt(i);
    if (inString) {
      if (char === 0x5c) {
        i += 1;
      } else if (char === 0x22) {
        inString = false;
      }
    } else if (char === 0x22) {
      inString = true;
    } else if (char === 0x7b) {
      depth += 1;
    } else if (char === 0x7d) {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return -1;
}

/**
 * Every `"media"` object in `text` that carries a base64 `data` and a `mimetype`, in order of
 * appearance, with the range it occupies. A candidate that does not parse is skipped.
 *
 * @returns {{ start: number, end: number, media: Record<string, unknown> }[]}
 */
function findInlineMedia(text) {
  const found = [];
  MEDIA_KEY.lastIndex = 0;
  let match;
  while ((match = MEDIA_KEY.exec(text)) !== null) {
    const start = match.index + match[0].length - 1;
    const end = objectEnd(text, start);
    if (end === -1) {
      continue;
    }
    MEDIA_KEY.lastIndex = end;
    let media;
    try {
      media = JSON.parse(text.slice(start, end));
    } catch {
      continue;
    }
    if (
      media != null &&
      typeof media === 'object' &&
      !Array.isArray(media) &&
      typeof media.data === 'string' &&
      BASE64.test(media.data) &&
      typeof media.mimetype === 'string' &&
      media.mimetype.trim() !== ''
    ) {
      found.push({ start, end, media });
    }
  }
  return found;
}

/** The name the person sees: the message's file name less any path, or a name from the type. */
function nameOf(media, deps) {
  const given =
    typeof media.filename === 'string'
      ? [...media.filename]
          .filter((char) => char.charCodeAt(0) > 0x1f && char !== '\u007f')
          .join('')
          .split(/[\\/]/)
          .pop()
          .trim()
      : '';
  if (given) {
    return given.slice(0, MAX_NAME_LENGTH);
  }
  const extension = deps.extensionFromMime?.(media.mimetype.split(';')[0].trim().toLowerCase());
  return extension ? `whatsapp-file.${extension}` : 'whatsapp-file';
}

/** The `file` note of a file that could not be taken in. */
function failureNote(reason, detail) {
  const why = FAILURE_WORDS[reason] ?? FAILURE_WORDS.other;
  const extra = detail ? ` (${detail})` : '';
  return `[A file this message carries could not be added to the conversation: ${why}${extra}. Its content was removed from this result; say so to the user instead of trying to read it.]`;
}

/**
 * Takes one media object into the conversation.
 *
 * @returns {Promise<{ note: string, textBlock?: string, parts?: object[], file?: object }>}
 */
async function takeInlineFile({ media, user, appConfig, conversationId, provider, deps }) {
  const { maxBytes } = fileLimits(appConfig, deps);
  /** The size is known from the length before a byte is decoded. */
  if (Math.floor((media.data.length * 3) / 4) > maxBytes) {
    throw new FileLinkError('size', 'larger than the limit for a file here');
  }
  const buffer = Buffer.from(media.data, 'base64');
  if (buffer.length === 0) {
    throw new FileLinkError('other', 'the file is empty');
  }
  return takeBuffer({
    buffer,
    name: nameOf(media, deps),
    declaredType: media.mimetype.split(';')[0].trim().toLowerCase(),
    user,
    appConfig,
    conversationId,
    provider,
    deps,
    reuse: INLINE_FILE_REUSE,
  });
}

/** The object as the model reads it: everything the server sent but `data`, and `file` saying what became of it. */
function withoutData(media, note) {
  const rest = { ...media, file: note };
  delete rest.data;
  return JSON.stringify(rest);
}

/**
 * The tool result of a server that declares `inlineFiles`, with the media its messages carry turned
 * into files. `answer` is the `[text, artifact]` pair a recognised provider gets; anything else comes
 * back as it was, and so does a result with no such media.
 *
 * @returns {Promise<unknown>} the same shape as `answer`
 */
async function absorbInlineFiles({
  answer,
  user,
  appConfig,
  conversationId,
  provider,
  serverName,
  toolName,
  deps = defaultDeps(),
}) {
  if (!Array.isArray(answer) || typeof answer[0] !== 'string') {
    return answer;
  }
  const [text, artifact] = answer;
  const found = findInlineMedia(text);
  if (found.length === 0) {
    return answer;
  }

  const textBlocks = [];
  const parts = [];
  const files = [];
  let rewritten = '';
  let cursor = 0;
  let taken = 0;
  for (const { start, end, media } of found) {
    let note;
    if (taken >= MAX_FILES_PER_RESULT) {
      note = failureNote('limit', `at most ${MAX_FILES_PER_RESULT}`);
    } else {
      taken += 1;
      try {
        const result = await takeInlineFile({
          media,
          user,
          appConfig,
          conversationId,
          provider,
          deps,
        });
        note = result.note;
        if (result.textBlock) {
          textBlocks.push(result.textBlock);
        }
        if (result.parts) {
          parts.push(...result.parts);
        }
        if (result.file) {
          files.push(result.file);
        }
      } catch (error) {
        const reason = error instanceof FileLinkError ? error.reason : 'other';
        logger.warn(
          `[MCP][${serverName}][${toolName}] An inline file was not taken in (${reason}): ${error?.message}`,
        );
        note = failureNote(
          reason,
          error instanceof FileLinkError && reason !== 'storage' ? error.message : '',
        );
      }
    }
    rewritten += text.slice(cursor, start) + withoutData(media, note);
    cursor = end;
  }
  rewritten += text.slice(cursor);

  const merged = { ...(artifact ?? {}) };
  if (parts.length > 0) {
    merged.content = [...(Array.isArray(merged.content) ? merged.content : []), ...parts];
  }
  if (files.length > 0) {
    merged[FILE_LINKS_ARTIFACT] = [
      ...(Array.isArray(merged[FILE_LINKS_ARTIFACT]) ? merged[FILE_LINKS_ARTIFACT] : []),
      ...files,
    ];
  }
  return [
    [rewritten, ...textBlocks].join('\n\n'),
    Object.keys(merged).length > 0 ? merged : undefined,
  ];
}

module.exports = { findInlineMedia, absorbInlineFiles };
