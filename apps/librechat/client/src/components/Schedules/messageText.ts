import type { TMessage } from 'librechat-data-provider';

/** The words of a message as typed: its text parts joined, or its plain text when it has no parts. */
export function messageText(message: TMessage): string {
  if (typeof message.content === 'string') {
    return message.content;
  }
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => {
        if (part == null) {
          return '';
        }
        if (typeof part === 'string') {
          return part;
        }
        if ('text' in part) {
          return part.text || '';
        }
        return '';
      })
      .join('');
  }
  return message.text || '';
}
