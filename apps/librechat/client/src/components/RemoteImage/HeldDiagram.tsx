import { useId } from 'react';
import { useLocalize } from '~/hooks';
import Address from './Address';

/** A diagram that would request a file while it is drawn: its source, the addresses read in it and a button to draw it. */
export default function HeldDiagram({
  source,
  addresses,
  onDraw,
}: {
  source: string;
  addresses: readonly string[];
  onDraw: () => void;
}) {
  const localize = useLocalize();
  const id = useId();
  return (
    <div
      data-testid="remote-diagram"
      className="border-border-light bg-surface-primary-alt text-text-secondary flex w-full flex-col gap-1 rounded-lg border p-3 text-sm"
    >
      <p id={`${id}-line`}>
        {localize('com_ui_remote_diagram')}{' '}
        <button
          type="button"
          className="text-text-primary focus-visible:ring-ring-primary rounded-sm underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
          aria-describedby={`${id}-line`}
          onClick={onDraw}
        >
          {localize('com_ui_remote_diagram_draw')}
        </button>
      </p>
      {addresses.map((href) => (
        <Address key={href} href={href} />
      ))}
      {addresses.length > 0 && (
        <p className="text-xs">{localize('com_ui_remote_diagram_partial')}</p>
      )}
      <pre className="max-h-60 overflow-auto font-mono text-xs whitespace-pre-wrap">{source}</pre>
    </div>
  );
}
