import { useState } from 'react';
import { ArrowUp } from 'lucide-react';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';

/** A question about the project, sent as the first message of a new chat in it. */
export default function Composer({ name, onAsk }: { name: string; onAsk: (text: string) => void }) {
  const localize = useLocalize();
  const [text, setText] = useState('');
  const label = localize('com_ui_project_ask', { name });
  return (
    <form
      className="border-border-light flex shrink-0 items-center gap-2 border-t px-4 py-3 md:px-6"
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim()) {
          onAsk(text.trim());
        }
      }}
    >
      <Input
        value={text}
        onChange={(event) => setText(event.target.value)}
        aria-label={label}
        placeholder={label}
        className="min-w-0 flex-1"
      />
      <Button
        type="submit"
        size="icon"
        disabled={!text.trim()}
        aria-label={localize('com_nav_send_message')}
      >
        <ArrowUp className="size-4" aria-hidden="true" />
      </Button>
    </form>
  );
}
