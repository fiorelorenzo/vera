import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Button, Input } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { CONTROL } from '../ui';

/**
 * The full-control address of a browser, for a person's coding agent (LOR-932, `docs/servers/browser.md`). An agent that has it drives the whole browser
 * through the DevTools protocol, with every site the browser is signed in to; a voice never does, it keeps its gated tools. The address is made on
 * the person's machine by `vera browser url <name>` (`http://127.0.0.1:<port>/<token>`, the token in a file only that user reads), so this page shows
 * the command and what it prints and never a token: it has none to show.
 */
export function FullControl({ name }: { name: string }) {
  const localize = useLocalize();
  const command = `vera browser url ${name}`;
  const [state, setState] = useState<'idle' | 'copied' | 'manual'>('idle');
  useEffect(() => setState('idle'), [command]);
  const copy = () => {
    const writing = navigator.clipboard?.writeText(command);
    if (!writing) return setState('manual');
    writing.then(
      () => setState('copied'),
      () => setState('manual'),
    );
  };
  const copied = state === 'copied';
  return (
    <div role="group" aria-labelledby={`browser-${name}-control`} className="min-w-0">
      <p id={`browser-${name}-control`} className="text-sm font-medium">
        {localize('com_tenant_settings_browsers_control_title')}
      </p>
      <p className="text-text-secondary mt-0.5 text-xs">
        {localize('com_tenant_settings_browsers_control_help')}
      </p>
      <p className="text-text-secondary mt-3 text-xs">
        {localize('com_tenant_settings_browsers_control_command')}
      </p>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <code
          data-testid={`browser-${name}-command`}
          className="border-border-medium bg-surface-secondary min-w-0 flex-[1_1_12rem] rounded-lg border px-3 py-2.5 font-mono text-xs break-all"
        >
          {command}
        </code>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          aria-label={localize('com_tenant_settings_browsers_control_copy_label', { name })}
          onClick={copy}
        >
          {copied ? (
            <Check className="mr-1.5 h-4 w-4" aria-hidden="true" />
          ) : (
            <Copy className="mr-1.5 h-4 w-4" aria-hidden="true" />
          )}
          {copied ? localize('com_ui_copied') : localize('com_ui_copy')}
        </Button>
        <span role="status" className="sr-only">
          {copied ? localize('com_ui_copied') : ''}
        </span>
      </div>
      {state === 'manual' ? (
        <Input
          readOnly
          dir="ltr"
          autoComplete="off"
          spellCheck={false}
          aria-label={localize('com_tenant_settings_browsers_control_command')}
          className={`${CONTROL} mt-2 min-w-0 font-mono text-xs`}
          value={command}
          onFocus={(event) => event.currentTarget.select()}
        />
      ) : null}
      <p className="text-text-secondary mt-2 text-xs">
        {localize('com_tenant_settings_browsers_control_how')}
      </p>
      <p className="text-text-secondary mt-1 text-xs">
        {localize('com_tenant_settings_browsers_control_machine')}{' '}
        <Link
          to="/settings?area=my-connections&tab=machines"
          className="font-medium underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
        >
          {localize('com_tenant_settings_browsers_control_machine_link')}
        </Link>
      </p>
    </div>
  );
}
