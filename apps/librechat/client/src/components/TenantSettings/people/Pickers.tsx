import { Logo } from '~/components/Logo';
import { CAPABILITIES, capKey, connectorLogo, heldBy, serverTitle, voiceLabel } from '../labels';
import { Checklist } from '../ui';
import type { PickOption } from '../ui';
import { SECTIONS, orderGrants, sectionsHeld, sectionsToStore } from './ops';
import type { Scope, Section } from './ops';
import { ScopePicker, StoredScope } from './ScopePicker';
import { useLocalize } from '~/hooks';

/**
 * The capabilities as tick options, each in words with a sentence under it (`capKey`). `held` is what the role holds: a capability another
 * one already holds (`settings.write` holds the three additions) is ticked and fixed, and says which one holds it.
 */
export function useCapabilityOptions(held: readonly string[] = []): PickOption[] {
  const t = useLocalize();
  return CAPABILITIES.map((capability) => {
    const by = heldBy(capability, held);
    return {
      value: capability,
      label: t(capKey(capability)),
      hint: by
        ? t('com_tenant_settings_cap_included', { capability: t(capKey(by)) })
        : t(capKey(capability, '_help')),
      locked: by !== undefined,
    };
  });
}

/**
 * Voices and connectors the configuration declares, as tick options named in words. A role's connectors are the services the
 * assistant may use on the person's behalf: the installation's own (dispatch, handoffs, watch, pages, skills, artifacts) are
 * governed by capabilities and sections, and a browser mount by its owner, so none is offered here (`ownServices`, from the
 * service). `services` is that set, to drop from a stored list before it is drawn.
 */
export function useReachOptions(
  config: Record<string, any>,
  lang: string,
  ownServices: readonly string[] = [],
) {
  const services = new Set(ownServices);
  const voices: PickOption[] = (Array.isArray(config.voices) ? config.voices : []).map(
    (voice: Record<string, any>) => ({ value: String(voice.id), label: voiceLabel(voice, lang) }),
  );
  const connectors: PickOption[] = (Array.isArray(config.servers) ? config.servers : [])
    .filter(
      (server: Record<string, any>) =>
        server.personal !== true && !services.has(String(server.name)),
    )
    .map((server: Record<string, any>) => ({
      value: String(server.name),
      label: serverTitle(server, lang),
      lead: (
        <Logo
          logo={connectorLogo(server)}
          name={serverTitle(server, lang)}
          hue={String(server.name)}
          size="sm"
          className="mt-0.5"
        />
      ),
    }));
  return { voices, connectors, services };
}

/** The capabilities that mean something only while a part of the installation is on, and which part. */
const FEATURE_OF: Partial<Record<string, 'outside' | 'desktop'>> = {
  'outside.connect': 'outside',
  'desktop.use': 'desktop',
};

/** "What they can do": the capabilities, ticked from what is held; an administrator role shows all of them ticked and fixed. */
export function GrantsPicker({
  value,
  onChange,
  disabled,
  everything,
  features,
}: {
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  /** An administrator role holds every capability: shown ticked, not editable. */
  everything?: boolean;
  /** The installation's features: a capability of a part that is off is not offered, unless a role already holds it. */
  features?: Partial<Record<'outside' | 'desktop', boolean>>;
}) {
  const t = useLocalize();
  /* The permissions of one's own accounts, the browser's two among them, are given in "What people may connect", so they are no switch here. */
  const personal = (grant: string) =>
    grant.startsWith('accounts.') || grant === 'browser.use' || grant === 'browsers.add';
  const offered = (grant: string) => {
    const part = FEATURE_OF[grant];
    return part === undefined || features?.[part] === true || value.includes(grant);
  };
  const options = useCapabilityOptions(everything ? [] : value).filter(
    (option) => !personal(option.value) && offered(option.value),
  );
  return (
    <Checklist
      legend={t('com_tenant_settings_people_can')}
      help={everything ? t('com_tenant_settings_people_can_admin') : undefined}
      options={options}
      value={
        everything ? options.map((option) => option.value) : value.filter((each) => !personal(each))
      }
      onChange={(next) => onChange(orderGrants([...next, ...value.filter(personal)]))}
      disabled={disabled || everything}
    />
  );
}

/** The sections that can be ticked: the own-agents row only where people may build agents (`access.agents: personal`). */
const visibleSections = (personal: boolean): Section[] =>
  SECTIONS.filter((section) => personal || section !== 'agents');

/** "What they see in Vera": the sections of the rail as tick options, each in words with a sentence under it. */
function useSectionOptions(personal: boolean): PickOption[] {
  const t = useLocalize();
  return visibleSections(personal).map((section) => ({
    value: section,
    label: t(`com_tenant_settings_section_${section}` as const),
    hint: t(`com_tenant_settings_section_${section}_help` as const),
  }));
}

/**
 * "What they see in Vera": a tick per section of the rail, from the role's list (every section when it lists none). An
 * administrator role sees everything and is shown without ticks. Chats are always there and are not a row.
 */
export function SectionsPicker({
  value,
  onChange,
  disabled,
  everything,
  personal,
}: {
  /** The role's stored list, or `undefined` when it lists none (every section). */
  value: unknown;
  onChange: (next: Section[]) => void;
  disabled?: boolean;
  everything?: boolean;
  personal: boolean;
}) {
  const t = useLocalize();
  const options = useSectionOptions(personal);
  const visible = visibleSections(personal);
  if (everything) {
    return (
      <p className="text-text-secondary py-3 text-sm">
        {t('com_tenant_settings_people_sections_admin')}
      </p>
    );
  }
  return (
    <Checklist
      legend={t('com_tenant_settings_people_sections')}
      help={t('com_tenant_settings_people_sections_help')}
      options={options}
      value={sectionsHeld(value).filter((section) => visible.includes(section))}
      onChange={(next) => onChange(sectionsToStore(next, value, visible))}
      disabled={disabled}
    />
  );
}

type Reach = { voices: PickOption[]; connectors: PickOption[]; services?: ReadonlySet<string> };

/**
 * A stored connectors list without the installation's own services: a role that still names one keeps loading, and is shown
 * without it. A list that names nothing else keeps them, visible and removable, rather than read as "Everything".
 */
function withoutServices(list: unknown, services?: ReadonlySet<string>): unknown {
  if (!Array.isArray(list) || services === undefined || services.size === 0) return list;
  const kept = list.filter((id) => !services.has(String(id)));
  return kept.length > 0 ? kept : list;
}

/** "Which voices" and "Which connectors" over lists already in the file (a card): ticks are stored at once, as staged edits. */
export function StoredReach({
  voices,
  connectors,
  options,
  onVoices,
  onConnectors,
  disabled,
}: {
  voices: unknown;
  connectors: unknown;
  options: Reach;
  onVoices: (next: string[]) => void;
  onConnectors: (next: string[]) => void;
  disabled?: boolean;
}) {
  const t = useLocalize();
  return (
    <>
      <StoredScope
        legend={t('com_tenant_settings_people_voices')}
        help={t('com_tenant_settings_people_voices_help')}
        options={options.voices}
        empty={t('com_tenant_settings_people_voices_none')}
        list={voices}
        onList={onVoices}
        disabled={disabled}
      />
      <StoredScope
        legend={t('com_tenant_settings_people_connectors')}
        help={t('com_tenant_settings_people_connectors_help')}
        note={t('com_tenant_settings_people_connectors_note')}
        options={options.connectors}
        empty={t('com_tenant_settings_people_connectors_none')}
        list={withoutServices(connectors, options.services)}
        onList={onConnectors}
        disabled={disabled}
      />
    </>
  );
}

/** The same two pickers over a choice held by a dialog. */
export function DraftReach({
  voices,
  connectors,
  options,
  onVoices,
  onConnectors,
}: {
  voices: Scope;
  connectors: Scope;
  options: Reach;
  onVoices: (next: Scope) => void;
  onConnectors: (next: Scope) => void;
}) {
  const t = useLocalize();
  return (
    <>
      <ScopePicker
        legend={t('com_tenant_settings_people_voices')}
        help={t('com_tenant_settings_people_voices_help')}
        options={options.voices}
        empty={t('com_tenant_settings_people_voices_none')}
        value={voices}
        onChange={onVoices}
      />
      <ScopePicker
        legend={t('com_tenant_settings_people_connectors')}
        help={t('com_tenant_settings_people_connectors_help')}
        note={t('com_tenant_settings_people_connectors_note')}
        options={options.connectors}
        empty={t('com_tenant_settings_people_connectors_none')}
        value={connectors}
        onChange={onConnectors}
      />
    </>
  );
}

/**
 * "Show the voice picker": one tick on a role, off unless the file says `true`. The administrator role carries it too, since
 * its people hold every voice either way and the picker is the only thing the switch decides for them.
 */
export function VoicePickerToggle({
  value,
  onChange,
  disabled,
}: {
  /** The stored `voicePicker` of the role, or `undefined` when the file does not say (off). */
  value: unknown;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  const t = useLocalize();
  return (
    <div className="py-3">
      <label className="flex min-h-11 cursor-pointer items-start gap-2.5 text-sm">
        <input
          type="checkbox"
          className="mt-0.5 h-5 w-5 shrink-0"
          checked={value === true}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span className="min-w-0">
          <span className="text-text-primary block font-medium">
            {t('com_tenant_settings_people_voice_picker')}
          </span>
          <span className="text-text-secondary block text-xs">
            {t('com_tenant_settings_people_voice_picker_help')}
          </span>
        </span>
      </label>
    </div>
  );
}
