/** TENANT-ONLY. Words that ask the voice to redo a part of a plan's proposal, or all of it. */
import { useId, useState } from 'react';
import { Button, Textarea } from '@librechat/client';
import { useLocalize } from '~/hooks';

/** The same function at every draw, so that it focuses when the field appears and not after. */
const focusOnce = (node: HTMLElement | null) => node?.focus();

export default function ChangeForm({
  send,
  close,
}: {
  /** True when it was taken. */
  send: (text: string) => Promise<boolean>;
  close: () => void;
}) {
  const localize = useLocalize();
  const id = useId();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    if (await send(text.trim())) {
      close();
      return;
    }
    setBusy(false);
  };
  return (
    <form onSubmit={submit} className="space-y-2">
      <label htmlFor={id} className="text-text-secondary block text-xs font-medium">
        {localize('com_ui_plan_tree_change_label')}
      </label>
      <Textarea
        id={id}
        /* Opened by a press: the words are what comes next. */
        ref={focusOnce}
        rows={2}
        maxLength={1000}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <div className="flex gap-2">
        <Button
          type="submit"
          variant="submit"
          size="sm"
          className="max-sm:min-h-11"
          disabled={busy || text.trim() === ''}
        >
          {localize('com_ui_plan_tree_send')}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="max-sm:min-h-11"
          onClick={close}
        >
          {localize('com_ui_cancel')}
        </Button>
      </div>
    </form>
  );
}
