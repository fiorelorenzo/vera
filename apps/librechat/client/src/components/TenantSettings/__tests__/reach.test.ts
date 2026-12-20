import { EMPTY_STAGED, stage, stageBackup, stageFile, stageImage } from '../ops';
import { reachOf } from '../reach';
import type { SchemaNode } from '../types';

const node = (restart: string): SchemaNode => ({ 'x-vera': { restart } }) as SchemaNode;
const schema: SchemaNode = {
  properties: {
    features: { properties: { watch: node('render'), cleanup: node('live') } },
    voices: { items: { properties: { label: node('sync'), model: node('render') } } },
    roles: { items: { properties: { members: node('render'), grants: node('sync') } } },
    brand: node('rebuild'),
  },
};
const config = {
  features: { watch: false },
  voices: [{ id: 'main', label: 'Vera' }],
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

  it('treats a field the schema does not describe as a restart, as the service does', () => {
    expect(reach(stage(EMPTY_STAGED, config, ['somethingNew'], 1)).restart).toBe('render');
  });

  it('counts a legal page, and a brand image, as part of the app itself, and a prompt as an agent sync', () => {
    expect(reach(stageFile(EMPTY_STAGED, '', 'legal/privacy.md', 'x')).restart).toBe('rebuild');
    expect(reach(stageFile(EMPTY_STAGED, '', 'prompts/main.md', 'x')).restart).toBe('sync');
    expect(
      reach(stageImage(EMPTY_STAGED, 'brand/logo.png', { base64: 'a', dataUrl: 'b' })).restart,
    ).toBe('rebuild');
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
