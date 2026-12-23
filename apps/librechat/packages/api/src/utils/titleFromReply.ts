/**
 * TENANT-ONLY. A Claude plan writes a title as a forced tool call (`titleMethod: structured`). Claude Opus and Sonnet 5.5 and later refuse a forced call, so
 * the subscription proxy sends the choice as automatic and the model may answer in prose, which the structured parser throws on. The chat still gets a
 * title: the reply when it reads as one, else the first words of what the person wrote.
 */

const MAX_CHARS = 60;
const MAX_WORDS = 8;
const FALLBACK_WORDS = 6;

/** The text of a model message's content: a string, or its text blocks. */
function textOf(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((block: { type?: string; text?: string }) => (block?.type === 'text' ? block.text : ''))
    .join('');
}

/** `line` without the markdown, the "Title:" label and the quotes a model puts around a title. */
const bare = (line: string): string =>
  line
    .replace(/[*_`#]+/g, '')
    .trim()
    .replace(/^(title|titolo)\s*:\s*/i, '')
    .replace(/^["'“‘]+|["'”’]+$/g, '')
    .trim();

/** The reply as a title, or `''` when it is an answer and not a title. */
function asTitle(reply: string): string {
  const lines = reply
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
    .split('\n')
    .map(bare)
    .filter(Boolean);
  if (lines.length !== 1) {
    return '';
  }
  const [line] = lines;
  const short = line.length <= MAX_CHARS && line.split(/\s+/).length <= MAX_WORDS;
  return short && !/[.!?:…{}]$/.test(line) ? line : '';
}

/**
 * The title of a chat whose title model answered without the tool call it was asked for.
 *
 * @param content - the content of the model's message.
 * @param userText - what the person wrote.
 * @returns a short title; `''` only when neither holds any text.
 */
export function titleFromReply(content: unknown, userText: string): string {
  const title = asTitle(textOf(content));
  if (title) {
    return title;
  }
  const first = userText.split('\n').map(bare).find(Boolean) ?? '';
  const words = first.split(/\s+/).slice(0, FALLBACK_WORDS).join(' ');
  return [...words]
    .slice(0, MAX_CHARS)
    .join('')
    .replace(/[\s.,;:!?…-]+$/, '');
}
