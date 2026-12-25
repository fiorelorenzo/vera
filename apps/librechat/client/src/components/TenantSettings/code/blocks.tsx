import { useState } from 'react';
import type { ReactNode } from 'react';
import { CircleCheck, CircleX, Copy } from 'lucide-react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** A state said with its icon and words, never by colour alone. */
export function State({ ok, children }: { ok: boolean; children: ReactNode }) {
  const Icon = ok ? CircleCheck : CircleX;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 text-sm font-medium',
        ok ? 'text-status-success' : 'text-status-error',
      )}
    >
      <Icon aria-hidden="true" className="h-4 w-4 shrink-0" />
      {children}
    </span>
  );
}

/** A value to be typed somewhere else: shown whole, with a button that copies it. */
export function CopyValue({ label, value }: { label: string; value: string }) {
  const localize = useLocalize();
  const [copied, setCopied] = useState(false);
  return (
    <div className="grid gap-1.5 md:grid-cols-[11rem_1fr_auto] md:items-center md:gap-3">
      <span className="text-sm font-medium">{label}</span>
      <code className="bg-surface-tertiary rounded-md px-3 py-2 font-mono text-xs break-words">
        {value}
      </code>
      <Button
        type="button"
        variant="outline"
        className="min-h-11 justify-self-start"
        aria-label={localize('com_tenant_settings_code_copy_value', { name: label })}
        onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true))}
      >
        <Copy aria-hidden="true" className="mr-1.5 h-4 w-4" />
        {localize(copied ? 'com_tenant_settings_code_copied' : 'com_tenant_settings_code_copy')}
      </Button>
    </div>
  );
}

/** One of the numbered steps of a setup: done, the one in hand, or still to come. */
export function Step({
  number,
  done,
  current,
  title,
  children,
}: {
  number: number;
  done: boolean;
  current: boolean;
  title: string;
  children?: ReactNode;
}) {
  const localize = useLocalize();
  return (
    <li className="flex gap-3 py-4" aria-current={current ? 'step' : undefined}>
      {done ? (
        <CircleCheck
          role="img"
          aria-label={localize('com_tenant_settings_code_step_done')}
          className="text-status-success h-6 w-6 shrink-0"
        />
      ) : (
        <span
          aria-hidden="true"
          className={cn(
            'border-border-medium flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-xs font-semibold',
            current && 'bg-text-primary text-surface-primary border-text-primary',
          )}
        >
          {number}
        </span>
      )}
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold">{title}</p>
        {current ? <div className="mt-2 flex flex-col gap-3">{children}</div> : null}
      </div>
    </li>
  );
}
