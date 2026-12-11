import { Building2, UserRound } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';

const CARD =
  'flex min-h-11 w-full items-start gap-3 rounded-lg border border-border-light p-3 text-left text-sm hover:bg-surface-hover motion-safe:transition-colors motion-safe:duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2';

type Option = {
  id: 'installation' | 'mine';
  icon: LucideIcon;
  title: TranslationKeys;
  help: TranslationKeys;
  onPick: () => void;
};

/**
 * The first question of Add in the administrator's Connections area (LOR-1106): whose the new connector is. The installation's goes on to
 * the wizard here, where the voices and roles that use it are chosen; one's own goes to the person's Connections page, whose wizard stamps
 * the owner and mounts it on that person's voices. One click on a card answers; Cancel goes back to the list.
 */
export function OwnerChoice({
  onInstallation,
  onMine,
  onCancel,
}: {
  onInstallation: () => void;
  onMine: () => void;
  onCancel: () => void;
}) {
  const localize = useLocalize();
  const options: Option[] = [
    {
      id: 'installation',
      icon: Building2,
      title: 'com_tenant_settings_connectors_whose_installation',
      help: 'com_tenant_settings_connectors_whose_installation_help',
      onPick: onInstallation,
    },
    {
      id: 'mine',
      icon: UserRound,
      title: 'com_tenant_settings_connectors_whose_mine',
      help: 'com_tenant_settings_connectors_whose_mine_help',
      onPick: onMine,
    },
  ];
  return (
    <section aria-labelledby="connector-owner-choice" className="flex flex-col gap-4">
      <h3 id="connector-owner-choice" className="text-base font-semibold">
        {localize('com_tenant_settings_connectors_whose_title')}
      </h3>
      <ul className="grid gap-3 md:grid-cols-2">
        {options.map(({ id, icon: Icon, title, help, onPick }) => (
          <li key={id}>
            <button
              type="button"
              data-testid={`connector-owner-${id}`}
              className={CARD}
              onClick={onPick}
            >
              <span
                aria-hidden="true"
                className="border-border-light bg-surface-tertiary inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border"
              >
                <Icon className="h-5 w-5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-semibold">{localize(title)}</span>
                <span className="text-text-secondary block text-xs">{localize(help)}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      <div>
        <Button type="button" variant="outline" className="min-h-11" onClick={onCancel}>
          {localize('com_ui_cancel')}
        </Button>
      </div>
    </section>
  );
}
