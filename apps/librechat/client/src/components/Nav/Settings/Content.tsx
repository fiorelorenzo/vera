import type { RegistryPart, SettingsContextValue, SettingEntry } from './types';
import { useLocalize } from '~/hooks';
import { registry } from './registry';
import Section from './Section';
import { TABS } from './types';

function visible(entry: SettingEntry, ctx: SettingsContextValue): boolean {
  return !entry.show || entry.show(ctx);
}

/** The blocks a section of Impostazioni draws from the registry: each part's blocks in the tab's order, a block only when something in it shows. */
export default function Content({
  parts,
  ctx,
}: {
  parts: RegistryPart[];
  ctx: SettingsContextValue;
}) {
  const localize = useLocalize();
  return (
    <div>
      {parts.flatMap((part) => {
        const tab = TABS.find((t) => t.id === part.tab);
        if (!tab) {
          return [];
        }
        return tab.sections
          .filter((section) => !part.sections || part.sections.includes(section.id))
          .map((section) => {
            const entries = registry.filter(
              (e) => e.tab === part.tab && e.section === section.id && visible(e, ctx),
            );
            if (entries.length === 0) {
              return null;
            }
            return (
              <Section
                key={`${part.tab}-${section.id}`}
                heading={localize(section.labelKey)}
                icon={section.icon}
                danger={section.danger}
              >
                {entries.map((e) => {
                  const Cmp = e.Component;
                  return (
                    <div key={e.id} data-settings-row className="min-h-11 px-4 py-3 empty:hidden">
                      <Cmp />
                    </div>
                  );
                })}
              </Section>
            );
          });
      })}
    </div>
  );
}
