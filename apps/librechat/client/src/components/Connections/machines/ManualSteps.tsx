import type { Ref } from 'react';
import { useLocalize } from '~/hooks';
import { Fold } from '~/components/TenantSettings/connectors/Fold';
import { KEY_FILE, manualBlocks } from './manual';
import type { Receives } from './model';

/** A block of text to read or copy: the command, or what the machine's client would write for an agent. */
export function Pre({
  text,
  testId,
  preRef,
}: {
  text: string;
  testId?: string;
  /** Lets the caller move the focus to the block (it then takes `tabIndex={-1}`). */
  preRef?: Ref<HTMLPreElement>;
}) {
  return (
    <pre
      ref={preRef}
      tabIndex={preRef ? -1 : undefined}
      data-testid={testId}
      className="border-border-light bg-surface-secondary text-text-primary overflow-x-auto rounded-lg border p-3 font-mono text-xs break-all whitespace-pre-wrap focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
    >
      {text}
    </pre>
  );
}

/**
 * The "set it up by hand" section, closed until opened, one block per coding agent and limited to what the machine receives. The wizard's
 * second step and an active machine's details both show it, so what a person reads by hand is the same in both.
 */
export function ManualSteps({
  origin,
  relay,
  receives,
  title,
  className,
}: {
  origin: string;
  relay: string;
  receives: Receives;
  /** The closed section's heading; the wizard's asks "Prefer to set it up by hand?", a machine's row names the button. */
  title: string;
  /** Overrides the fold's top margin. */
  className?: string;
}) {
  const localize = useLocalize();
  return (
    <Fold className={className} title={title} help={localize('com_machines_manual_help')}>
      <div className="flex flex-col gap-3 py-3">
        <p className="text-text-secondary text-xs">
          {localize('com_machines_manual_key', { file: KEY_FILE })}
        </p>
        {manualBlocks(origin, relay, receives).map((block) => (
          <div key={block.id} data-testid={`manual-${block.id}`} className="flex flex-col gap-1">
            <span className="text-text-secondary text-xs font-semibold">{block.title}</span>
            <Pre text={block.text} />
          </div>
        ))}
      </div>
    </Fold>
  );
}
