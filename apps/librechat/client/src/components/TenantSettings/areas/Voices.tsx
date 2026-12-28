import { useState } from 'react';
import { ArrowLeft, ChevronRight } from 'lucide-react';
import { Button } from '@librechat/client';
import useFirstAgentName from '~/hooks/Config/useFirstAgentName';
import { useLocalize } from '~/hooks';
import { AvatarEditor } from '../AvatarEditor';
import { TextFileEditor } from '../Editors';
import { Field } from '../Fields';
import { TextRow } from '../TextRow';
import { ToolsEditor } from '../ToolsEditor';
import { VoiceAvatar } from '../VoiceAvatar';
import type { AvatarSpec, Palette } from '../VoiceAvatar';
import { currentValue } from '../ops';
import { Logo } from '~/components/Logo';
import { isBrowserMount } from '../people/ops';
import { connectorLogo, isHeadConnector, nodeAt, serverTitle, textOf, voiceLabel } from '../labels';
import { AreaIntro, Block, Callout, Checklist, Disclosure, ENTER, card } from '../ui';
import { VoiceModelControl } from '../models/Defaults';
import { FaceEditor } from '../voices/FaceEditor';
import { facesOn, rootIndex, voiceFace } from '../voices/face';
import { AgentsChoice, agentsModeOf } from '../voices/AgentsChoice';
import { PicturesRow } from '../voices/PicturesRow';
import type { AreaProps } from './types';

const ADVANCED = ['softDefault', 'ceiling', 'describeIntent'] as const;

function VoiceEditor({ index, p, onBack }: { index: number; p: AreaProps; onBack: () => void }) {
  const localize = useLocalize();
  const firstAgentName = useFirstAgentName();
  const voices: Array<Record<string, any>> = p.state.config.voices ?? [];
  const voice = voices[index];
  const item = p.schema.properties?.voices?.items;
  const servers: Array<Record<string, any>> = p.state.config.servers ?? [];
  const get = (name: string) => currentValue(p.state.config, p.staged, ['voices', index, name]);
  const mounted = (get('servers') as string[] | undefined) ?? [];
  // Two groups: what a person added (a connector), and the installation's own services (dispatch, web search, watches, pages, skills, artifacts,
  // memory), switched on for the installation in Features and given to a voice here. A browser is neither: a voice is given a browser from the
  // browser's own panel (Browsers, Manage), because a browser belongs to a person.
  const connectors = servers.filter((s) => isHeadConnector(s));
  const builtIns = servers.filter(
    (s) => s.personal !== true && !isHeadConnector(s) && !isBrowserMount(s.name),
  );
  const connectorNames = new Set(connectors.map((s) => String(s.name)));
  const builtInNames = new Set(builtIns.map((s) => String(s.name)));
  /** Replaces the ticked names of one group and keeps every other mounted name as it is. */
  const setMounted = (group: Set<string>, next: string[]) =>
    p.onChange(['voices', index, 'servers'], [...mounted.filter((n) => !group.has(n)), ...next]);
  // A voice of another person is a stub with nothing of it (`foreign`): it is not offered as a child.
  const others = voices.filter((v, i) => i !== index && v.foreign !== true);
  const subagents = (get('subagents') ?? {}) as { childVoices?: string[]; allowSelf?: boolean };
  const name = textOf(get('label'), p.lang) || voiceLabel(voice, p.lang);
  const avatar = (get('avatar') ?? {}) as AvatarSpec;
  const palette = currentValue(p.state.config, p.staged, ['brand', 'palette']) as
    | Palette
    | undefined;
  const faces = facesOn(p.state.config, p.staged);
  const isRoot = index === rootIndex(p.state.config, p.staged);

  return (
    <div className={ENTER}>
      <Button variant="ghost" className="mb-3 -ml-2 min-h-11 gap-2" onClick={onBack}>
        <ArrowLeft aria-hidden="true" className="h-4 w-4" />
        {localize('com_tenant_settings_voices_all')}
      </Button>
      <div className="mb-5 flex items-center gap-3">
        <VoiceAvatar
          spec={avatar}
          palette={palette}
          name={name}
          staged={p.staged}
          face={voiceFace(p.state.config, p.staged, index)}
          size="lg"
        />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-lg font-semibold tracking-tight">{name}</h2>
          <p className="text-text-secondary mt-0.5 text-sm">
            {localize('com_tenant_settings_voices_editor_text')}
          </p>
        </div>
      </div>
      {!p.canWrite ? (
        <Callout tone="warn" className="mb-4">
          {localize('com_tenant_settings_read_only')}
        </Callout>
      ) : null}

      {faces ? (
        <Block
          title={
            isRoot
              ? localize('com_tenant_settings_face_title_root', { name })
              : localize('com_tenant_settings_face_title')
          }
          help={localize(
            isRoot ? 'com_tenant_settings_face_root_help' : 'com_tenant_settings_face_help',
            { name: firstAgentName },
          )}
        >
          <div className={card}>
            <FaceEditor index={index} voiceName={name} p={p} />
          </div>
        </Block>
      ) : null}

      <Block title={localize('com_tenant_settings_voices_who')}>
        <div className={card}>
          <TextRow
            id={`v${index}-label`}
            label={localize('com_tenant_settings_voices_name')}
            help={localize('com_tenant_settings_voices_name_help')}
            path={['voices', index, 'label']}
            config={p.state.config}
            staged={p.staged}
            onChange={p.onChange}
            disabled={!p.canWrite}
          />
          <TextRow
            id={`v${index}-description`}
            label={localize('com_tenant_settings_voices_description')}
            help={localize('com_tenant_settings_voices_description_help')}
            path={['voices', index, 'description']}
            config={p.state.config}
            staged={p.staged}
            onChange={p.onChange}
            disabled={!p.canWrite}
            multiline
          />
          {faces ? null : (
            <AvatarEditor
              index={index}
              voiceId={String(voice.id)}
              voiceName={name}
              config={p.state.config}
              staged={p.staged}
              canWrite={p.canWrite}
              onChange={p.onChange}
              onFile={p.onFile}
            />
          )}
        </div>
      </Block>

      {typeof voice.prompt === 'string' ? (
        <Block
          title={localize('com_tenant_settings_voices_instructions')}
          help={localize('com_tenant_settings_voices_instructions_help')}
        >
          <div className={card}>
            <TextFileEditor
              file={voice.prompt}
              title={localize('com_tenant_settings_voices_instructions_title')}
              staged={p.staged}
              canWrite={p.canWrite}
              onFile={p.onFile}
            />
          </div>
        </Block>
      ) : null}

      <Block
        title={localize('com_tenant_settings_voices_model')}
        help={localize('com_tenant_settings_voices_model_help')}
      >
        <div className={card}>
          <div className="py-3">
            <VoiceModelControl
              index={index}
              voiceId={String(voice.id)}
              jobs={p.state.modelJobs}
              label={localize('com_tenant_settings_voices_model')}
              config={p.state.config}
              staged={p.staged}
              canWrite={p.canWrite}
              onChange={p.onChange}
            />
          </div>
          <PicturesRow index={index} p={p} />
        </div>
      </Block>

      <Block
        title={localize('com_tenant_settings_voices_connectors')}
        help={localize('com_tenant_settings_voices_connectors_help')}
      >
        <div className={card}>
          <Checklist
            legend={localize('com_tenant_settings_voices_connectors_legend')}
            options={connectors.map((s) => ({
              value: String(s.name),
              label: serverTitle(s, p.lang),
              lead: (
                <Logo
                  logo={connectorLogo(s)}
                  name={serverTitle(s, p.lang)}
                  hue={String(s.name)}
                  size="sm"
                  className="mt-0.5"
                />
              ),
            }))}
            value={mounted.filter((n) => connectorNames.has(n))}
            disabled={!p.canWrite}
            onChange={(next) => setMounted(connectorNames, next)}
          />
        </div>
      </Block>

      {builtIns.length > 0 ? (
        <Block
          title={localize('com_tenant_settings_voices_builtins')}
          help={localize('com_tenant_settings_voices_builtins_help')}
        >
          <div className={card}>
            <Checklist
              legend={localize('com_tenant_settings_voices_builtins_legend')}
              options={builtIns.map((s) => ({
                value: String(s.name),
                label: serverTitle(s, p.lang),
                lead: (
                  <Logo
                    logo={connectorLogo(s)}
                    name={serverTitle(s, p.lang)}
                    hue={String(s.name)}
                    size="sm"
                    className="mt-0.5"
                  />
                ),
              }))}
              value={mounted.filter((n) => builtInNames.has(n))}
              disabled={!p.canWrite}
              onChange={(next) => setMounted(builtInNames, next)}
            />
          </div>
        </Block>
      ) : null}

      <Block
        title={localize('com_tenant_settings_tools')}
        help={localize('com_tenant_settings_voices_tools_help')}
      >
        <div className={card}>
          <ToolsEditor
            index={index}
            config={p.state.config}
            staged={p.staged}
            catalog={p.catalog}
            servers={servers}
            lang={p.lang}
            canWrite={p.canWrite}
            onChange={p.onChange}
          />
        </div>
      </Block>

      {others.length > 0 && item?.properties?.subagents ? (
        <Block
          title={localize('com_tenant_settings_voices_help_others')}
          help={localize('com_tenant_settings_voices_help_others_help')}
        >
          <div className={card}>
            <Checklist
              legend={localize('com_tenant_settings_voices_help_others_legend')}
              options={others.map((v) => ({ value: String(v.id), label: voiceLabel(v, p.lang) }))}
              value={subagents.childVoices ?? []}
              disabled={!p.canWrite}
              onChange={(next) =>
                p.onChange(['voices', index, 'subagents'], { ...subagents, childVoices: next })
              }
            />
          </div>
        </Block>
      ) : null}

      <Disclosure>
        <div className="divide-border-light divide-y">
          {ADVANCED.map((name) => (
            <Field
              key={name}
              id={`v${index}-${name}`}
              node={nodeAt(p.schema, ['voices', 0, name])}
              path={['voices', index, name]}
              config={p.state.config}
              staged={p.staged}
              lang={p.lang}
              onChange={p.onChange}
            />
          ))}
        </div>
      </Disclosure>
    </div>
  );
}

export default function Voices(p: AreaProps) {
  const localize = useLocalize();
  const voices: Array<Record<string, any>> = p.state.config.voices ?? [];
  const [open, setOpen] = useState<number | null>(null);
  const palette = currentValue(p.state.config, p.staged, ['brand', 'palette']) as
    | Palette
    | undefined;

  if (open !== null && voices[open]) {
    return <VoiceEditor index={open} p={p} onBack={() => setOpen(null)} />;
  }
  return (
    <div className={ENTER}>
      <AreaIntro
        title={localize('com_tenant_settings_area_voices')}
        text={localize('com_tenant_settings_voices_intro')}
      />
      <ul className={card}>
        {voices.map((voice, i) => {
          if (voice.foreign === true) {
            return null;
          }
          // What is staged shows at once: a voice renamed or given another picture reads as it will after Save.
          const name =
            textOf(currentValue(p.state.config, p.staged, ['voices', i, 'label']), p.lang) ||
            voiceLabel(voice, p.lang);
          const description = textOf(voice.description, p.lang);
          const count = (voice.servers ?? []).length;
          const avatar = (currentValue(p.state.config, p.staged, ['voices', i, 'avatar']) ??
            {}) as AvatarSpec;
          return (
            <li key={voice.id}>
              <button
                type="button"
                className="hover:bg-surface-hover flex min-h-16 w-full items-center gap-3 py-3 text-left transition-colors duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
                onClick={() => setOpen(i)}
              >
                <VoiceAvatar
                  spec={avatar}
                  palette={palette}
                  name={name}
                  staged={p.staged}
                  face={voiceFace(p.state.config, p.staged, i)}
                />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium">{name}</span>
                  {description ? (
                    <span className="text-text-secondary block truncate text-xs">
                      {description}
                    </span>
                  ) : null}
                  <span className="text-text-secondary block text-xs">
                    {localize('com_tenant_settings_voices_uses', { count })}
                  </span>
                </span>
                <ChevronRight aria-hidden="true" className="text-text-secondary h-4 w-4 shrink-0" />
              </button>
            </li>
          );
        })}
      </ul>

      <Block
        title={localize('com_tenant_settings_voices_agents_title')}
        help={localize('com_tenant_settings_voices_agents_help')}
      >
        <AgentsChoice
          value={agentsModeOf(currentValue(p.state.config, p.staged, ['access', 'agents']))}
          // `access` is the people's: the service asks for `users.manage`, so the control is only live for who holds it.
          disabled={!p.state.capabilities.includes('users.manage')}
          onChange={(next) => p.onChange(['access', 'agents'], next)}
        />
      </Block>
    </div>
  );
}
