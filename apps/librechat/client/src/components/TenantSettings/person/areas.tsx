import { Brain, Cpu, Database, DoorOpen, Monitor, Plug, UserRound } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import ConnectionsSection from '~/components/Connections';
import type { TranslationKeys } from '~/hooks';
import WhoIsInPage from '~/components/WhoIsIn/WhoIsInPage';
import RegistrySection from './RegistrySection';
import useIsPerson from '~/utils/person';
import OwnModels from './OwnModels';
import MyModels from './MyModels';

/** What decides whether a person is offered a section: what the head answered for them (`/api/config`), never a guess. */
export type PersonAccess = {
  /** The Settings service is mounted on this installation. */
  settingsEnabled: boolean;
  /** The memory page is mounted. */
  memoryBrowserEnabled: boolean;
  /** Apps outside Vera may be let in here (`features.outside`). */
  outsideEnabled: boolean;
  /** Somebody who is only in a team: their models are their keys, and memory has its page alone. */
  person?: boolean;
  sees: (section: 'connections' | 'memory') => boolean;
};

export type PersonArea = {
  id: string;
  icon: LucideIcon;
  title: TranslationKeys;
  text: TranslationKeys;
  /** What somebody only in a team finds in it, where that is less than a member does. */
  personText?: TranslationKeys;
  /** A section of tables takes the room the page gives; a form is 720 px (the frame's two kinds). */
  wide?: boolean;
  offered: (access: PersonAccess) => boolean;
  View: () => JSX.Element | null;
};

const Account = () => <RegistrySection section="account" />;
const Models = () => (useIsPerson() ? <OwnModels /> : <MyModels />);
const Device = () => <RegistrySection section="device" />;
const Data = () => <RegistrySection section="data" />;
const Memory = () => <RegistrySection section="memory" />;

/**
 * A person's own sections of Impostazioni (2026-12-01, One settings page for everyone and Which pages live in the rail): account and profile, the models their
 * work runs on, this device's preferences, Connessioni, Memoria's tools, data and privacy. Skills are a page of the rail, not a section. `my-connections` and
 * `my-models` are not `connections` and `models`: those ids are the administrator's areas.
 */
export const PERSON_AREAS: PersonArea[] = [
  {
    id: 'account',
    icon: UserRound,
    title: 'com_settings_person_account',
    text: 'com_settings_person_account_text',
    personText: 'com_person_account_text',
    offered: () => true,
    View: Account,
  },
  {
    id: 'my-models',
    icon: Cpu,
    title: 'com_settings_person_models',
    text: 'com_settings_person_models_text',
    personText: 'com_person_models_text',
    wide: true,
    offered: ({ settingsEnabled }) => settingsEnabled,
    View: Models,
  },
  {
    id: 'device',
    icon: Monitor,
    title: 'com_settings_person_device',
    text: 'com_settings_person_device_text',
    personText: 'com_person_device_text',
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
    id: 'who-is-in',
    icon: DoorOpen,
    title: 'com_who_title',
    text: 'com_who_nav_text',
    wide: true,
    offered: ({ outsideEnabled }) => outsideEnabled,
    View: WhoIsInPage,
  },
  {
    id: 'memory',
    icon: Brain,
    title: 'com_settings_person_memory',
    text: 'com_settings_person_memory_text',
    offered: ({ memoryBrowserEnabled, sees, person }) =>
      !person && memoryBrowserEnabled && sees('memory'),
    View: Memory,
  },
  {
    id: 'data',
    icon: Database,
    title: 'com_settings_person_data',
    text: 'com_settings_person_data_text',
    personText: 'com_person_data_text',
    offered: () => true,
    View: Data,
  },
];
