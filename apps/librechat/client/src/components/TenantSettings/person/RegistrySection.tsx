import { useState } from 'react';
import { Monitor } from 'lucide-react';
import { SettingsTabValues } from 'librechat-data-provider';
import PageTabs, { pageTabPanelId } from '~/components/PageShell/PageTabs';
import { useSettingsContext } from '~/components/Nav/Settings/context';
import Content from '~/components/Nav/Settings/Content';
import { isOffered, PAGE_SECTION_PARTS, TABS } from '~/components/Nav/Settings/types';
import { registry } from '~/components/Nav/Settings/registry';
import type { RegistryPageSection, SettingsTab } from '~/components/Nav/Settings/types';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { AreaIntro } from '../ui';
import DeviceReach from './DeviceReach';

const TITLE: Record<RegistryPageSection, TranslationKeys> = {
  account: 'com_settings_person_account',
  device: 'com_settings_person_device',
  memory: 'com_settings_person_memory',
  data: 'com_settings_person_data',
};

const TEXT: Record<RegistryPageSection, TranslationKeys> = {
  account: 'com_settings_person_account_text',
  device: 'com_settings_person_device_text',
  memory: 'com_settings_person_memory_text',
  data: 'com_settings_person_data_text',
};

/** TENANT-ONLY: what somebody only in a team finds in a section, which is less. */
const PERSON_TEXT: Partial<Record<RegistryPageSection, TranslationKeys>> = {
  account: 'com_person_account_text',
  device: 'com_person_device_text',
  data: 'com_person_data_text',
};

/**
 * The words a section says about how it saves, one rule for the page: what is only the person's own saves at once and a short note confirms it. This
 * device's preferences are kept in the browser and show at once; the others are sent to the head; a change that restarts the assistant or reaches
 * other people is not here but in the administrator's areas, staged in the bar.
 */
const SAVES: Record<RegistryPageSection, TranslationKeys> = {
  account: 'com_settings_saves_server',
  device: 'com_settings_saves_device',
  memory: 'com_settings_saves_server',
  data: 'com_settings_saves_data',
};

/**
 * "su questo dispositivo": the label of the preferences that live in this browser and nowhere else (2026-12-01, One settings page for everyone). A person
 * who opens Vera on another device finds that device's own.
 */
export function DeviceLabel() {
  const localize = useLocalize();
  return (
    <span
      data-testid="device-label"
      className="border-border-medium text-text-secondary inline-flex h-[22px] items-center gap-1.5 rounded border px-2 text-xs font-semibold whitespace-nowrap"
    >
      <Monitor aria-hidden="true" className="h-3.5 w-3.5" />
      {localize('com_settings_on_this_device')}
    </span>
  );
}

/** The device section's tabs: the stock dialog's General, Chat, Voice and About (and Langfuse where the person may), one at a time. */
function DeviceTabs() {
  const localize = useLocalize();
  const ctx = useSettingsContext();
  const offered = TABS.filter(
    (tab) =>
      PAGE_SECTION_PARTS.device.some((part) => part.tab === tab.id) &&
      (!tab.show || tab.show(ctx)) &&
      /* A tab with nothing to offer this person is none of theirs. */
      registry.some((entry) => entry.tab === tab.id && isOffered(entry, ctx)),
  );
  const [asked, setAsked] = useState<SettingsTab>(SettingsTabValues.GENERAL);
  const active = offered.find((tab) => tab.id === asked)?.id ?? offered[0].id;
  return (
    <>
      <PageTabs
        idPrefix="device"
        label={localize('com_settings_device_tabs')}
        tabs={offered.map((tab) => ({ id: tab.id, label: localize(tab.labelKey) }))}
        active={active}
        onChange={setAsked}
      />
      <div
        role="tabpanel"
        id={pageTabPanelId('device', active)}
        aria-labelledby={`device-tab-${active}`}
      >
        <Content
          parts={PAGE_SECTION_PARTS.device.filter((part) => part.tab === active)}
          ctx={ctx}
        />
      </div>
    </>
  );
}

/**
 * A section of a person's own Impostazioni that the stock settings fill: account, this device, data and privacy, and the memory section's switch. Each
 * says how it saves above its first block.
 */
export default function RegistrySection({
  section,
  children,
}: {
  section: RegistryPageSection;
  /** What the section draws after the registry's blocks (the memory tools). */
  children?: React.ReactNode;
}) {
  const localize = useLocalize();
  const ctx = useSettingsContext();
  return (
    <div data-testid={`person-${section}`}>
      <AreaIntro
        title={localize(TITLE[section])}
        text={localize((ctx.person ? PERSON_TEXT[section] : undefined) ?? TEXT[section])}
        action={section === 'device' ? <DeviceLabel /> : undefined}
      />
      <p className="text-text-secondary mb-5 text-xs" data-testid="person-saves">
        {localize(SAVES[section])}
      </p>
      {/* TENANT-ONLY: somebody only in a team is pushed nothing. */}
      {section === 'account' && !ctx.person ? <DeviceReach /> : null}
      {section === 'device' ? (
        <DeviceTabs />
      ) : (
        <Content parts={PAGE_SECTION_PARTS[section]} ctx={ctx} />
      )}
      {children}
    </div>
  );
}
