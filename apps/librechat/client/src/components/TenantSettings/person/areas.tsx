import { Brain, Database, Monitor, Plug, ShieldCheck, UserRound } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { CleanupPanel } from '~/components/MemoryBrowser/CleanupPanel';
import ConnectionsSection from '~/components/Connections';
import type { TranslationKeys } from '~/hooks';
import ApprovalSection from './ApprovalSection';
import RegistrySection from './RegistrySection';

/** What decides whether a person is offered a section: what the head answered for them (`/api/config`), never a guess. */
export type PersonAccess = {
  /** The Settings service is mounted on this installation. */
  settingsEnabled: boolean;
  /** The memory page is mounted. */
  memoryBrowserEnabled: boolean;
  /** The person may give assignments to coding agents (`dispatch.use`) on an installation that runs them: what the head answered in `/api/config`. */
  dispatchEnabled: boolean;
  sees: (section: 'connections' | 'memory') => boolean;
};

export type PersonArea = {
  id: string;
  icon: LucideIcon;
  title: TranslationKeys;
  text: TranslationKeys;
  /** A section of tables takes the room the page gives; a form is 720 px (the frame's two kinds). */
  wide?: boolean;
  offered: (access: PersonAccess) => boolean;
  View: () => JSX.Element | null;
};

const Account = () => <RegistrySection section="account" />;
const Device = () => <RegistrySection section="device" />;
const Data = () => <RegistrySection section="data" />;
const Memory = () => (
  <RegistrySection section="memory">
    <CleanupPanel />
  </RegistrySection>
);

/**
 * A person's own sections of Impostazioni (2026-12-01, One settings page for everyone and Which pages live in the rail): account and profile, this device's
 * preferences, Connessioni, how the person's assignments ask for approval (LOR-1120), Memoria's tools, data and privacy. Skills are a page of the rail, not a section. `my-connections` is not `connections`: that id is
 * the administrator's area, whose address has always meant everyone's connections.
 */
export const PERSON_AREAS: PersonArea[] = [
  {
    id: 'account',
    icon: UserRound,
    title: 'com_settings_person_account',
    text: 'com_settings_person_account_text',
    offered: () => true,
    View: Account,
  },
  {
    id: 'device',
    icon: Monitor,
    title: 'com_settings_person_device',
    text: 'com_settings_person_device_text',
    offered: () => true,
    View: Device,
  },
  {
    id: 'my-connections',
    icon: Plug,
    title: 'com_connections_title',
    text: 'com_settings_person_connections_text',
    wide: true,
    offered: ({ settingsEnabled, sees }) => settingsEnabled && sees('connections'),
    View: ConnectionsSection,
  },
  {
    id: 'agent-approvals',
    icon: ShieldCheck,
    title: 'com_settings_person_approvals',
    text: 'com_settings_person_approvals_text',
    offered: ({ settingsEnabled, dispatchEnabled }) => settingsEnabled && dispatchEnabled,
    View: ApprovalSection,
  },
  {
    id: 'memory',
    icon: Brain,
    title: 'com_settings_person_memory',
    text: 'com_settings_person_memory_text',
    offered: ({ memoryBrowserEnabled, sees }) => memoryBrowserEnabled && sees('memory'),
    View: Memory,
  },
  {
    id: 'data',
    icon: Database,
    title: 'com_settings_person_data',
    text: 'com_settings_person_data_text',
    offered: () => true,
    View: Data,
  },
];
