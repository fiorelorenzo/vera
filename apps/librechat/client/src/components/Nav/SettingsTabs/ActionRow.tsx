import type { ReactNode } from 'react';

/**
 * A row of the data and privacy section: what the action is and what it does, always written under the title (never behind a hover, which a phone
 * has none of), and the action at the end. The action of a revoke or a clear is a red outline; solid red is only inside its confirmation.
 */
export default function ActionRow({
  id,
  title,
  help,
  children,
}: {
  id: string;
  title: string;
  help: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div className="min-w-0 flex-[1_1_14rem]">
        <div className="font-medium">{title}</div>
        <div id={`${id}-help`} className="text-text-secondary mt-0.5 text-xs">
          {help}
        </div>
      </div>
      {children}
    </div>
  );
}
