import { Eye } from 'lucide-react';
import { Spinner } from '@librechat/client';
import type { ChatSharePreview } from './chatSharePreview';
import { useLocalize } from '~/hooks';

/** The one line on what the others will see: how many messages and tool results, and whether the files are in. */
export function ChatSees({
  preview,
  loading,
  filesIncluded,
}: {
  preview: ChatSharePreview;
  loading: boolean;
  filesIncluded: boolean;
}) {
  const localize = useLocalize();
  if (loading) {
    return <Spinner className="size-4" />;
  }
  if (preview.messages === 0) {
    return <>{localize('com_chat_share_preview_empty')}</>;
  }
  const parts = [localize('com_chat_share_preview_messages', { count: preview.messages })];
  if (preview.toolResults > 0) {
    parts.push(
      localize('com_chat_share_preview_tools', {
        count: preview.toolResults,
        names: preview.tools.join(', '),
      }),
    );
  }
  if (preview.files > 0) {
    parts.push(
      localize(
        filesIncluded ? 'com_chat_share_preview_files_in' : 'com_chat_share_preview_files_out',
        { count: preview.files },
      ),
    );
  }
  return <>{localize('com_audience_sees', { list: parts.join('; ') })}</>;
}

/** The first lines of the copy, as whoever opens it will read them. */
export function ChatExcerpts({ preview }: { preview: ChatSharePreview }) {
  const localize = useLocalize();
  if (preview.lines.length === 0) {
    return null;
  }
  return (
    <section data-testid="chat-share-preview" aria-labelledby="chat-share-preview-title">
      <h3
        id="chat-share-preview-title"
        className="text-text-primary flex items-center gap-1.5 text-sm font-semibold"
      >
        <Eye className="size-4" aria-hidden="true" />
        {localize('com_chat_share_preview')}
      </h3>
      {preview.code ? (
        <p data-testid="chat-share-preview-code" className="text-text-secondary mt-1 text-xs">
          {localize('com_chat_share_preview_code')}
        </p>
      ) : null}
      <ol className="mt-1 flex flex-col gap-1" data-testid="chat-share-preview-lines">
        {preview.lines.map((line, index) => (
          <li key={`${index}-${line.text}`} className="text-text-secondary text-xs">
            <span className="text-text-primary font-medium">
              {localize(line.mine ? 'com_chat_share_preview_you' : 'com_chat_share_preview_answer')}
              {': '}
            </span>
            {line.text}
          </li>
        ))}
      </ol>
    </section>
  );
}
