import fs from 'fs';
import os from 'os';
import path from 'path';
import type { CodeEnvRef } from 'librechat-data-provider';
import { logger } from '@librechat/data-schemas';
import type { DeploymentSkillsWatcher } from '../deploymentWatch';
import {
  DEPLOYMENT_SKILLS_DIR_ENV,
  DEPLOYMENT_SKILLS_PEOPLE_DIR_ENV,
  getDeploymentSkillById,
  getDeploymentSkillIds,
  getDeploymentSkillRegistry,
  initializeDeploymentSkills,
} from '../deployment';
import {
  DEPLOYMENT_SKILLS_WATCH_INTERVAL_ENV,
  MIN_DEPLOYMENT_SKILLS_WATCH_INTERVAL_MS,
  checkDeploymentSkillsNow,
  computeDeploymentSkillsSignature,
  resolveDeploymentSkillsWatchInterval,
  startDeploymentSkillsWatch,
} from '../deploymentWatch';

const DESCRIPTION = 'Use this skill when the deployment needs a hot-reload fixture.';

let root: string;
let skillsDir: string;
let watchers: DeploymentSkillsWatcher[] = [];
let tick = 0;

function skillMarkdown(name: string, body: string, extra = ''): string {
  return `---\nname: ${name}\ndescription: ${DESCRIPTION}\n${extra}---\n\n${body}\n`;
}

/** Explicit, strictly increasing mtimes so a same-size rewrite is still a visible change. */
async function writeFile(filePath: string, content: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await fs.promises.writeFile(filePath, content);
  tick += 5;
  const time = new Date(Date.now() + tick * 1000);
  await fs.promises.utimes(filePath, time, time);
}

async function writeSkill(name: string, body = 'first body', extra = ''): Promise<void> {
  await writeFile(path.join(skillsDir, name, 'SKILL.md'), skillMarkdown(name, body, extra));
}

function watchEnv(interval = '60000'): NodeJS.ProcessEnv {
  return {
    [DEPLOYMENT_SKILLS_DIR_ENV]: skillsDir,
    [DEPLOYMENT_SKILLS_WATCH_INTERVAL_ENV]: interval,
  };
}

async function startWatcher(): Promise<DeploymentSkillsWatcher> {
  const env = watchEnv();
  await initializeDeploymentSkills({ projectRoot: root, env });
  const watcher = startDeploymentSkillsWatch({ projectRoot: root, env });
  if (!watcher) {
    throw new Error('watcher did not start');
  }
  watchers.push(watcher);
  return watcher;
}

function bodyOf(name: string): string | undefined {
  return getDeploymentSkillRegistry()
    .list()
    .find((skill) => skill.name === name)?.body;
}

beforeEach(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'deployment-skills-watch-'));
  skillsDir = path.join(root, 'skill');
  await fs.promises.mkdir(skillsDir, { recursive: true });
  jest.spyOn(logger, 'info').mockImplementation(() => logger);
});

afterEach(async () => {
  watchers.forEach((watcher) => watcher.stop());
  watchers = [];
  jest.restoreAllMocks();
  const emptyRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'deployment-skills-empty-'));
  await initializeDeploymentSkills({ projectRoot: emptyRoot, env: {} });
  await Promise.all(
    [root, emptyRoot].map((dir) => fs.promises.rm(dir, { recursive: true, force: true })),
  );
});

describe('resolveDeploymentSkillsWatchInterval', () => {
  it.each([
    [undefined, null],
    ['', null],
    ['0', null],
    ['abc', null],
    ['-5', null],
    ['1500.5', null],
    ['5000', 5000],
    ['1', MIN_DEPLOYMENT_SKILLS_WATCH_INTERVAL_MS],
    ['999', MIN_DEPLOYMENT_SKILLS_WATCH_INTERVAL_MS],
  ])('reads %p as %p', (raw, expected) => {
    jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const env = raw === undefined ? {} : { [DEPLOYMENT_SKILLS_WATCH_INTERVAL_ENV]: raw };
    expect(resolveDeploymentSkillsWatchInterval(env)).toBe(expected);
  });
});

describe('startDeploymentSkillsWatch with several directories', () => {
  it('reloads when a file in ANY listed directory changes', async () => {
    const second = path.join(root, 'second');
    await writeSkill('alpha');
    await writeFile(path.join(second, 'beta', 'SKILL.md'), skillMarkdown('beta', 'b'));
    const env = {
      [DEPLOYMENT_SKILLS_DIR_ENV]: [skillsDir, second].join(path.delimiter),
      [DEPLOYMENT_SKILLS_WATCH_INTERVAL_ENV]: '60000',
    };
    await initializeDeploymentSkills({ projectRoot: root, env });
    const watcher = startDeploymentSkillsWatch({ projectRoot: root, env });
    if (!watcher) {
      throw new Error('watcher did not start');
    }
    watchers.push(watcher);

    expect(await watcher.checkNow()).toBe('reloaded');
    expect(await watcher.checkNow()).toBe('unchanged');

    await writeFile(path.join(second, 'beta', 'SKILL.md'), skillMarkdown('beta', 'changed body'));
    expect(await watcher.checkNow()).toBe('reloaded');

    await writeFile(path.join(second, 'gamma', 'SKILL.md'), skillMarkdown('gamma', 'g'));
    expect(await watcher.checkNow()).toBe('reloaded');
    expect(
      getDeploymentSkillRegistry()
        .list()
        .map((skill) => skill.name)
        .sort(),
    ).toEqual(['alpha', 'beta', 'gamma']);
  });
});

describe('checkDeploymentSkillsNow', () => {
  it('reloads at once when a watch is running, so a write is in the registry before the answer goes out', async () => {
    await writeSkill('alpha');
    const watcher = await startWatcher();
    await watcher.checkNow();

    await writeSkill('beta');
    expect(await checkDeploymentSkillsNow()).toBe('reloaded');
    expect(bodyOf('beta')).toContain('first body');
    expect(await checkDeploymentSkillsNow()).toBe('unchanged');
  });

  it('says nothing is watching when no watch runs', async () => {
    watchers.forEach((watcher) => watcher.stop());
    watchers = [];
    expect(await checkDeploymentSkillsNow()).toBe('not_watching');
  });
});

describe('startDeploymentSkillsWatch', () => {
  it('is off by default: no watcher, no timer', () => {
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    const setIntervalSpy = jest.spyOn(global, 'setInterval');

    expect(startDeploymentSkillsWatch({ projectRoot: root, env: watchEnv('') })).toBeNull();
    expect(startDeploymentSkillsWatch({ projectRoot: root, env: watchEnv('0') })).toBeNull();
    expect(startDeploymentSkillsWatch({ projectRoot: root, env: {} })).toBeNull();

    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(setIntervalSpy).not.toHaveBeenCalled();
  });

  it("schedules an unref'd timer so it never holds the process open", async () => {
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    await startWatcher();

    const timers = setTimeoutSpy.mock.results.map((result) => result.value as NodeJS.Timeout);
    expect(timers.length).toBeGreaterThan(0);
    expect(timers.every((timer) => timer.hasRef() === false)).toBe(true);
  });

  it('reloads once on the first poll, then only when the directory changes', async () => {
    await writeSkill('alpha');
    const watcher = await startWatcher();

    expect(await watcher.checkNow()).toBe('reloaded');
    expect(await watcher.checkNow()).toBe('unchanged');

    await writeSkill('alpha', 'second body');
    expect(await watcher.checkNow()).toBe('reloaded');
    expect(await watcher.checkNow()).toBe('unchanged');
  });

  it('serves a changed body through the getter and gives it a new sandbox cache version', async () => {
    await writeSkill('alpha', 'first body');
    const watcher = await startWatcher();
    await watcher.checkNow();
    const [id] = getDeploymentSkillIds();
    const before = getDeploymentSkillById(id);
    expect(before?.body).toContain('first body');

    await writeSkill('alpha', 'second body');
    expect(await watcher.checkNow()).toBe('reloaded');

    const after = getDeploymentSkillById(id);
    expect(after?.body).toContain('second body');
    expect(after?._id.toString()).toBe(id.toString());
    expect(after?.version).not.toBe(before?.version);
  });

  it('keeps the sandbox version and refs of a skill whose content did not change', async () => {
    await writeSkill('alpha');
    await writeSkill('beta');
    await writeFile(path.join(skillsDir, 'alpha', 'references', 'guide.md'), 'alpha guide');
    await writeFile(path.join(skillsDir, 'beta', 'references', 'guide.md'), 'beta guide');
    const watcher = await startWatcher();
    await watcher.checkNow();
    const find = (name: string) =>
      getDeploymentSkillRegistry()
        .list()
        .find((skill) => skill.name === name)!;
    const ref = {
      kind: 'skill',
      id: 'x',
      version: 1,
      storage_session_id: 's',
      file_id: 'f',
    } as unknown as CodeEnvRef;
    const alphaVersion = find('alpha').version;
    const betaVersion = find('beta').version;
    find('alpha').files[0].codeEnvRef = ref;
    find('beta').files[0].codeEnvRef = ref;

    await writeFile(path.join(skillsDir, 'beta', 'references', 'guide.md'), 'changed guide');
    expect(await watcher.checkNow()).toBe('reloaded');

    expect(find('alpha').version).toBe(alphaVersion);
    expect(find('alpha').files[0].codeEnvRef).toBe(ref);
    expect(find('beta').version).not.toBe(betaVersion);
    expect(find('beta').files[0].content).toBe('changed guide');
    expect(find('beta').files[0].codeEnvRef).toBeUndefined();
  });

  it('makes a deleted skill disappear and a new one appear', async () => {
    await writeSkill('alpha');
    await writeSkill('beta');
    const watcher = await startWatcher();
    await watcher.checkNow();
    const names = () =>
      getDeploymentSkillRegistry()
        .list()
        .map((skill) => skill.name)
        .sort();
    expect(names()).toEqual(['alpha', 'beta']);
    const [alphaId] = getDeploymentSkillRegistry()
      .list()
      .filter((skill) => skill.name === 'alpha')
      .map((skill) => skill._id);

    await fs.promises.rm(path.join(skillsDir, 'alpha'), { recursive: true });
    await writeSkill('gamma');
    expect(await watcher.checkNow()).toBe('reloaded');

    expect(names()).toEqual(['beta', 'gamma']);
    expect(getDeploymentSkillById(alphaId)).toBeNull();
  });

  it('keeps the previous registry when the reload throws and retries only on the next change', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    await writeSkill('alpha', 'good body');
    const watcher = await startWatcher();
    await watcher.checkNow();
    const previous = getDeploymentSkillRegistry();

    /** A half-written file: frontmatter opened but never closed. */
    await writeFile(path.join(skillsDir, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: x');
    expect(await watcher.checkNow()).toBe('failed');
    expect(getDeploymentSkillRegistry()).toBe(previous);
    expect(bodyOf('alpha')).toContain('good body');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('keeping the previous 1 skill(s)'));

    /** Same broken signature: no second attempt, no second log line. */
    expect(await watcher.checkNow()).toBe('unchanged');
    expect(warn).toHaveBeenCalledTimes(1);

    /** A duplicate name is also a load error and also keeps the old registry. */
    await writeSkill('alpha', 'fixed body');
    await writeFile(
      path.join(skillsDir, 'copy', 'SKILL.md'),
      skillMarkdown('alpha', 'duplicate name'),
    );
    expect(await watcher.checkNow()).toBe('failed');
    expect(getDeploymentSkillRegistry()).toBe(previous);
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('Duplicate deployment skill'));

    await fs.promises.rm(path.join(skillsDir, 'copy'), { recursive: true });
    expect(await watcher.checkNow()).toBe('reloaded');
    expect(getDeploymentSkillRegistry()).not.toBe(previous);
    expect(bodyOf('alpha')).toContain('fixed body');
  });
});

describe('startDeploymentSkillsWatch with the people directory (LOR-920)', () => {
  it('reloads when a person edits a skill, keeps two people apart and survives a broken skill', async () => {
    const people = path.join(root, 'people');
    await writeSkill('alpha');
    await writeFile(
      path.join(people, 'alice', 'skills', 'review', 'SKILL.md'),
      skillMarkdown('review', 'alice one'),
    );
    await writeFile(
      path.join(people, 'bob', 'skills', 'review', 'SKILL.md'),
      skillMarkdown('review', 'bob one'),
    );
    const env = { ...watchEnv(), [DEPLOYMENT_SKILLS_PEOPLE_DIR_ENV]: people };
    await initializeDeploymentSkills({ projectRoot: root, env });
    const watcher = startDeploymentSkillsWatch({ projectRoot: root, env });
    if (!watcher) {
      throw new Error('watcher did not start');
    }
    watchers.push(watcher);
    expect(await watcher.checkNow()).toBe('reloaded');
    expect(await watcher.checkNow()).toBe('unchanged');
    const bodyFor = (key: string) => {
      const registry = getDeploymentSkillRegistry();
      return registry.getByName('review', registry.ids({ personKey: key }))?.body;
    };
    expect(bodyFor('alice')).toContain('alice one');
    expect(bodyFor('bob')).toContain('bob one');

    await writeFile(
      path.join(people, 'alice', 'skills', 'review', 'SKILL.md'),
      skillMarkdown('review', 'alice two'),
    );
    expect(await watcher.checkNow()).toBe('reloaded');
    expect(bodyFor('alice')).toContain('alice two');
    expect(bodyFor('bob')).toContain('bob one');

    jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    await writeFile(
      path.join(people, 'bob', 'skills', 'bad', 'SKILL.md'),
      '---\nname: [oops\n---\n',
    );
    expect(await watcher.checkNow()).toBe('reloaded');
    expect(
      getDeploymentSkillRegistry()
        .list()
        .map((skill) => skill.name),
    ).toContain('alpha');
    expect(bodyFor('bob')).toContain('bob one');
  });
});

describe('computeDeploymentSkillsSignature', () => {
  it('moves on a rewrite, a new reference file and a removed skill, and holds still otherwise', async () => {
    await writeSkill('alpha');
    await writeSkill('beta');
    const initial = await computeDeploymentSkillsSignature(skillsDir);
    expect(await computeDeploymentSkillsSignature(skillsDir)).toBe(initial);

    await writeSkill('alpha', 'same size!');
    const rewritten = await computeDeploymentSkillsSignature(skillsDir);
    expect(rewritten).not.toBe(initial);

    await writeFile(path.join(skillsDir, 'beta', 'references', 'x.md'), 'x');
    const withReference = await computeDeploymentSkillsSignature(skillsDir);
    expect(withReference).not.toBe(rewritten);

    await fs.promises.rm(path.join(skillsDir, 'beta'), { recursive: true });
    expect(await computeDeploymentSkillsSignature(skillsDir)).not.toBe(withReference);
  });

  it('ignores what the loader ignores', async () => {
    await writeSkill('alpha');
    const before = await computeDeploymentSkillsSignature(skillsDir);

    await writeFile(path.join(skillsDir, 'README.md'), 'not a skill');
    await writeFile(path.join(skillsDir, 'drafts', 'notes.md'), 'no SKILL.md in this directory');
    await writeFile(path.join(skillsDir, 'group', 'nested', 'SKILL.md'), skillMarkdown('n', 'b'));

    expect(await computeDeploymentSkillsSignature(skillsDir)).toBe(before);
  });

  it('reports a missing directory as a value of its own instead of throwing', async () => {
    const missing = await computeDeploymentSkillsSignature(path.join(root, 'nope'));
    expect(missing).toBe('unreadable:ENOENT');
    expect(missing).not.toBe(await computeDeploymentSkillsSignature(skillsDir));
  });
});
