import {
  EMPTY_STAGED,
  barCount,
  stage,
  stageBackup,
  stageFile,
  stageImage,
  stagedCount,
} from '../ops';
import { reachOf } from '../reach';
import type { SchemaNode } from '../types';

const node = (restart: string): SchemaNode => ({ 'x-vera': { restart } }) as SchemaNode;
const schema: SchemaNode = {
  properties: {
    features: { properties: { watch: node('render'), cleanup: node('live') } },
    voices: {
      items: {
        properties: { label: node('sync'), model: node('render'), avatar: node('sync') },
      },
    },
    roles: { items: { properties: { members: node('render'), grants: node('sync') } } },
    brand: {
      properties: {
        // A map keyed by a hue the person names: one node describes every entry.
        palette: { additionalProperties: { properties: { fg: node('rebuild') } } } as SchemaNode,
      },
    },
  },
};
const config = {
  features: { watch: false },
  voices: [{ id: 'main', label: 'Vera', prompt: 'prompts/voice/main.md' }],
  roles: [{ name: 'Admins' }, { name: 'Sitters' }],
};
const reach = (staged: ReturnType<typeof stage>) => reachOf(staged, config, schema, 'en');

describe('what saving what is staged will do', () => {
  it('is the broadest restart class among the staged fields', () => {
    let staged = stage(EMPTY_STAGED, config, ['features', 'cleanup'], 1);
    expect(reach(staged).restart).toBe('live');
    staged = stage(staged, config, ['voices', 0, 'label'], 'V');
    expect(reach(staged).restart).toBe('sync');
    staged = stage(staged, config, ['features', 'watch'], true);
    expect(reach(staged).restart).toBe('render');
  });

  it('announces no restart for people only added to roles, and one for a removal, a move or anything staged beside it', () => {
    const held = {
      access: { owner: 'owner@example.com' },
      roles: [{ name: 'Sitters', members: ['ann@example.com'] }, { name: 'Cooks' }],
    };
    const sitters = (members: string[], from = EMPTY_STAGED) =>
      stage(from, held, ['roles', 0, 'members'], members);
    const restart = (staged: ReturnType<typeof stage>) =>
      reachOf(staged, held, schema, 'en').restart;

    const added = sitters(['ann@example.com', 'bea@example.com']);
    expect(reachOf(added, held, schema, 'en')).toMatchObject({
      restart: 'live',
      everyone: false,
      roles: ['Sitters'],
    });
    expect(restart(sitters([]))).toBe('render');
    // Already listed in another role, or the owner: not somebody who was in none.
    const moved = stage(added, held, ['roles', 1, 'members'], ['ann@example.com']);
    expect(restart(moved)).toBe('render');
    expect(restart(sitters(['ann@example.com', 'owner@example.com']))).toBe('render');
    expect(restart(stage(added, held, ['features', 'watch'], true))).toBe('render');
  });

  it('treats a field the schema does not describe as a restart, as the service does', () => {
    expect(reach(stage(EMPTY_STAGED, config, ['somethingNew'], 1)).restart).toBe('render');
  });

  it('counts a legal page as part of the app itself, and a prompt as an agent sync', () => {
    expect(reach(stageFile(EMPTY_STAGED, '', 'legal/privacy.md', 'x'))).toMatchObject({
      restart: 'rebuild',
      everyone: true,
    });
    expect(reach(stageFile(EMPTY_STAGED, '', 'prompts/voice/main.md', 'x')).restart).toBe('sync');
  });

  it('gives a prompt to the voice that names it, even when the prompt is the only change', () => {
    expect(reach(stageFile(EMPTY_STAGED, '', 'prompts/voice/main.md', 'x'))).toMatchObject({
      everyone: false,
      voices: ['Vera'],
    });
    // A file no voice names is the installation's.
    expect(reach(stageFile(EMPTY_STAGED, '', 'prompts/other.md', 'x')).everyone).toBe(true);
  });

  it('classes a palette change as a rebuild, as the service does: a map entry is described by the map’s one node', () => {
    expect(
      reach(stage(EMPTY_STAGED, config, ['brand', 'palette', 'primary', 'fg'], '#fff')),
    ).toMatchObject({
      restart: 'rebuild',
      everyone: true,
    });
  });

  it('gives a voice’s picture to that voice, as an agent sync, even when its avatar edit did not change', () => {
    const withLogo = {
      ...config,
      voices: [{ ...config.voices[0], avatar: { kind: 'logo', logo: 'brand/avatars/main.png' } }],
    };
    const staged = stageImage(EMPTY_STAGED, 'brand/avatars/main.png', {
      base64: 'a',
      dataUrl: 'b',
    });
    expect(reachOf(staged, withLogo, schema, 'en')).toMatchObject({
      restart: 'sync',
      everyone: false,
      voices: ['Vera'],
    });
  });

  it('gives a new picture to the voice whose staged avatar edit points at it, and one no voice names to the installation', () => {
    let staged = stageImage(EMPTY_STAGED, 'brand/avatars/main.png', { base64: 'a', dataUrl: 'b' });
    expect(reach(staged)).toMatchObject({ restart: 'sync', everyone: true });
    staged = stage(staged, config, ['voices', 0, 'avatar'], {
      kind: 'logo',
      logo: 'brand/avatars/main.png',
    });
    expect(reach(staged)).toMatchObject({ restart: 'sync', everyone: false, voices: ['Vera'] });
  });

  const faces: SchemaNode = {
    properties: {
      voices: {
        items: {
          properties: {
            label: node('sync'),
            avatar: {
              'x-vera': { restart: 'sync' },
              anyOf: [
                { properties: { kind: node('sync'), hue: node('sync') } },
                { properties: { kind: node('sync'), character: node('live') } },
              ],
            } as unknown as SchemaNode,
          },
        },
      },
    },
  };
  const held = { voices: [{ id: 'main', avatar: { kind: 'initial', hue: 'a' } }] };
  const wear = (value: Record<string, string>) =>
    stage(EMPTY_STAGED, held, ['voices', 0, 'avatar'], value);

  it('restarts nothing for a voice that takes or gives up a face, and does for another mark', () => {
    const restart = (staged: ReturnType<typeof stage>, from: unknown = held) =>
      reachOf(staged, from as typeof held, faces, 'en').restart;
    expect(restart(wear({ kind: 'initial', hue: 'b' }))).toBe('sync');
    expect(restart(wear({ kind: 'character', character: 'nora' }))).toBe('live');

    const worn = { voices: [{ id: 'main', avatar: { kind: 'character', character: 'owl' } }] };
    const image = 'brand/avatars/main.png';
    const off = stageImage(
      stage(EMPTY_STAGED, worn, ['voices', 0, 'avatar'], { kind: 'logo', logo: image, hue: 'a' }),
      image,
      { base64: 'AAAA', dataUrl: 'data:image/png;base64,AAAA' },
    );
    expect(restart(off, worn)).toBe('live');
  });

  it('takes the heavier class when a face is saved with a change that restarts', () => {
    const both = stage(
      wear({ kind: 'character', character: 'nora' }),
      held,
      ['voices', 0, 'label'],
      'V',
    );
    expect(reachOf(both, held, faces, 'en').restart).toBe('sync');
  });

  it('reaches only the roles named when every change is to a role, and everyone once one is not', () => {
    let staged = stage(EMPTY_STAGED, config, ['roles', 1, 'grants'], ['x']);
    expect(reach(staged)).toMatchObject({ everyone: false, roles: ['Sitters'], voices: [] });
    staged = stage(staged, config, ['voices', 0, 'model'], 'm');
    expect(reach(staged)).toMatchObject({ everyone: false, roles: ['Sitters'], voices: ['Vera'] });
    staged = stage(staged, config, ['features', 'watch'], true);
    expect(reach(staged).everyone).toBe(true);
  });

  it('counts the owner’s Backup settings as the whole installation with nothing to restart', () => {
    const data = {
      dir: '/b',
      defaultDir: '/b',
      schedule: { every: 'off' as const, at: '03:00', weekday: 0, keep: 7 },
    };
    const staged = stageBackup(EMPTY_STAGED, data, { dir: '/mnt' });
    expect(reachOf(staged, config, schema, 'en')).toMatchObject({
      restart: 'live',
      everyone: true,
    });
  });
});

describe('staging the Backup settings', () => {
  const data = {
    dir: '/b',
    defaultDir: '/b',
    schedule: { every: 'off' as const, at: '03:00', weekday: 0, keep: 7 },
  };

  it('holds a folder and a schedule apart, and drops each once it is put back', () => {
    let staged = stageBackup(EMPTY_STAGED, data, { dir: '/mnt' });
    staged = stageBackup(staged, data, { schedule: { ...data.schedule, every: 'day' } });
    expect(Object.keys(staged.backup ?? {})).toEqual(['dir', 'schedule']);
    staged = stageBackup(staged, data, { dir: '' });
    expect(Object.keys(staged.backup ?? {})).toEqual(['schedule']);
    staged = stageBackup(staged, data, { schedule: data.schedule });
    expect(staged.backup).toBeUndefined();
  });

  it('reads the default folder as an empty one', () => {
    expect(stageBackup(EMPTY_STAGED, data, { dir: '' }).backup).toBeUndefined();
  });
});

describe('what is counted', () => {
  const data = {
    dir: '/b',
    defaultDir: '/b',
    schedule: { every: 'off' as const, at: '03:00', weekday: 0, keep: 7 },
  };

  it('counts the Backup settings in the bar but not toward refusing a dialog, which only the tenant file’s positional edits make unsafe', () => {
    const staged = stageBackup(EMPTY_STAGED, data, { dir: '/mnt' });
    expect(barCount(staged)).toBe(1);
    expect(stagedCount(staged)).toBe(0);
  });
});

describe('a change of voices and connectors alone', () => {
  it('says the assistant restarts only where it cannot take it, and anything beside it says what it did', () => {
    const voice = stage(EMPTY_STAGED, config, ['voices', 0, 'label'], 'V');
    expect(reach(voice).onlyIfNeeded).toBe(true);
    const more = stage(EMPTY_STAGED, config, ['voices'], [...config.voices, { id: 'new' }]);
    expect(reach(more).onlyIfNeeded).toBe(false);
    expect(reach(stageFile(voice, '', 'prompts/voice/main.md', 'x')).onlyIfNeeded).toBe(true);
    expect(reach(stage(voice, config, ['features', 'watch'], true)).onlyIfNeeded).toBe(false);
    expect(reach(stageFile(voice, '', 'legal/privacy.md', 'x')).onlyIfNeeded).toBe(false);
    expect(reach(stage(EMPTY_STAGED, config, ['features', 'cleanup'], 1)).onlyIfNeeded).toBe(false);
  });
});
