import fs from 'fs';
import crypto from 'crypto';
import os from 'os';
import path from 'path';
import { Types } from 'mongoose';
import { logger } from '@librechat/data-schemas';
import type { CodeEnvRef } from 'librechat-data-provider';
import type { DeploymentSkillBaseMethods } from '../deployment';
import {
  DEPLOYMENT_SKILLS_DIR_ENV,
  DEPLOYMENT_SKILLS_OWNER_DIRS_ENV,
  DEPLOYMENT_SKILLS_OPTIONAL_DIRS_ENV,
  DEPLOYMENT_SKILLS_PEOPLE_DIR_ENV,
  getDeploymentSkillRegistry,
  createDeploymentSkillMethods,
  getDeploymentSkillDownloadStream,
  getDeploymentSkillIds,
  initializeDeploymentSkills,
  loadDeploymentSkillsFromDirectories,
  loadDeploymentSkillsFromDirectory,
  mergeDeploymentSkillIds,
  personSkillId,
  resolveDeploymentSkillDirectories,
  resolveDeploymentSkillDirectory,
} from '../deployment';

const DESCRIPTION = 'Use this skill when the deployment needs a shared testing fixture.';

let tempRoots: string[] = [];

async function makeTempRoot(): Promise<string> {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'deployment-skills-'));
  tempRoots.push(root);
  return root;
}

async function writeDeploymentSkill(
  root: string,
  options: {
    skillsDir?: string;
    folder?: string;
    name?: string;
    alwaysApply?: boolean;
    frontmatter?: string;
    /** The SKILL.md modification time, which dates the deployment row; left to the clock when omitted. */
    modifiedAt?: Date;
  } = {},
): Promise<string> {
  const skillsDir = options.skillsDir ?? 'skill';
  const folder = options.folder ?? options.name ?? 'analysis-kit';
  const name = options.name ?? folder;
  const skillDir = path.join(root, skillsDir, folder);
  await fs.promises.mkdir(path.join(skillDir, 'references'), { recursive: true });
  await fs.promises.mkdir(path.join(skillDir, 'assets'), { recursive: true });
  await fs.promises.writeFile(
    path.join(skillDir, 'SKILL.md'),
    options.frontmatter ??
      [
        '---',
        `name: ${name}`,
        `description: ${DESCRIPTION}`,
        'allowed-tools:',
        '  - execute_code',
        'disable-model-invocation: true',
        'user-invocable: false',
        `always-apply: ${options.alwaysApply === true ? 'true' : 'false'}`,
        '---',
        '',
        '# Analysis Kit',
        '',
        'Read references/guide.txt before answering.',
      ].join('\n'),
  );
  await fs.promises.writeFile(path.join(skillDir, 'references', 'guide.txt'), 'reference notes');
  await fs.promises.writeFile(path.join(skillDir, 'assets', 'pixel.bin'), Buffer.from([0, 1, 2]));
  if (options.modifiedAt) {
    await fs.promises.utimes(
      path.join(skillDir, 'SKILL.md'),
      options.modifiedAt,
      options.modifiedAt,
    );
  }
  return skillDir;
}

function encodeTestCursor(row: { _id: Types.ObjectId; updatedAt: Date }): string {
  return Buffer.from(
    JSON.stringify({
      updatedAt: row.updatedAt.toISOString(),
      _id: row._id.toString(),
    }),
  ).toString('base64');
}

afterEach(async () => {
  const emptyRoot = await makeTempRoot();
  await initializeDeploymentSkills({ projectRoot: emptyRoot, env: {} });
  await Promise.all(
    tempRoots.map((root) => fs.promises.rm(root, { recursive: true, force: true })),
  );
  tempRoots = [];
});

describe('resolveDeploymentSkillDirectory', () => {
  it('defaults to project root ./skill', () => {
    const root = path.join(os.tmpdir(), 'librechat-root');
    expect(resolveDeploymentSkillDirectory({ projectRoot: root, env: {} })).toEqual({
      directory: path.join(root, 'skill'),
      explicitlyConfigured: false,
    });
  });

  it('honors a relative DEPLOYMENT_SKILLS_DIR override', () => {
    const root = path.join(os.tmpdir(), 'librechat-root');
    const env = { [DEPLOYMENT_SKILLS_DIR_ENV]: 'config/skills' };
    expect(resolveDeploymentSkillDirectory({ projectRoot: root, env })).toEqual({
      directory: path.join(root, 'config', 'skills'),
      explicitlyConfigured: true,
    });
  });
});

describe('several deployment skill directories', () => {
  it('splits DEPLOYMENT_SKILLS_DIR on the path delimiter, keeping order and dropping repeats', () => {
    const root = path.join(os.tmpdir(), 'librechat-root');
    const env = {
      [DEPLOYMENT_SKILLS_DIR_ENV]: ['/a/shared', 'rel/vera', '/a/shared', ''].join(path.delimiter),
    };
    expect(resolveDeploymentSkillDirectories({ projectRoot: root, env })).toEqual({
      directories: ['/a/shared', path.join(root, 'rel', 'vera')],
      explicitlyConfigured: true,
      ownerDirectories: [],
      optionalDirectories: [],
    });
    expect(resolveDeploymentSkillDirectory({ projectRoot: root, env }).directory).toBe('/a/shared');
  });

  it('skips a directory listed as optional when it is absent, and still refuses any other absent directory (LOR-707)', async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, { skillsDir: 'learned', name: 'sending-existing-draft' });
    const env = {
      [DEPLOYMENT_SKILLS_DIR_ENV]: 'learned/team:learned',
      [DEPLOYMENT_SKILLS_OPTIONAL_DIRS_ENV]: 'learned/team',
    };
    // The team directory is not there yet: the head still starts, with what the other directory holds.
    await initializeDeploymentSkills({ projectRoot: root, env });
    expect(
      getDeploymentSkillRegistry()
        .list()
        .map((skill) => skill.name),
    ).toEqual(['sending-existing-draft']);
    // Written later (a hot reload, or the service made it after the head started): it is loaded.
    await writeDeploymentSkill(root, { skillsDir: 'learned/team', name: 'greeting-new-clients' });
    await initializeDeploymentSkills({ projectRoot: root, env });
    expect(
      getDeploymentSkillRegistry()
        .list()
        .map((skill) => skill.name)
        .sort(),
    ).toEqual(['greeting-new-clients', 'sending-existing-draft']);
    // A directory that is not listed as optional stays an error.
    await expect(
      initializeDeploymentSkills({
        projectRoot: root,
        env: { [DEPLOYMENT_SKILLS_DIR_ENV]: 'learned:missing' },
      }),
    ).rejects.toThrow(/directory not found/);
  });

  it('loads every directory into one registry, and the earlier directory wins a shared name', async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, { skillsDir: 'product', name: 'shared-one' });
    await writeDeploymentSkill(root, { skillsDir: 'product', name: 'clash' });
    await writeDeploymentSkill(root, { skillsDir: 'learned', name: 'learned-one' });
    await writeDeploymentSkill(root, { skillsDir: 'learned', name: 'clash' });
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

    const registry = await loadDeploymentSkillsFromDirectories(
      [path.join(root, 'product'), path.join(root, 'learned')],
      { projectRoot: root },
    );

    expect(
      registry
        .list()
        .map((skill) => skill.name)
        .sort(),
    ).toEqual(['clash', 'learned-one', 'shared-one']);
    const clash = registry.list().find((skill) => skill.name === 'clash');
    expect(clash?.sourceMetadata.directory).toContain('product');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"clash"'));
    warn.mockRestore();
  });

  it('still fails on a duplicate name inside one directory', async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, { skillsDir: 'product', folder: 'one', name: 'twice' });
    await writeDeploymentSkill(root, { skillsDir: 'product', folder: 'two', name: 'twice' });
    await expect(
      loadDeploymentSkillsFromDirectories([path.join(root, 'product')], { projectRoot: root }),
    ).rejects.toThrow();
  });

  it('skips a missing directory unless the list was configured explicitly', async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, { skillsDir: 'product', name: 'only-one' });
    const dirs = [path.join(root, 'product'), path.join(root, 'absent')];
    const registry = await loadDeploymentSkillsFromDirectories(dirs, { projectRoot: root });
    expect(registry.list().map((skill) => skill.name)).toEqual(['only-one']);
    await expect(
      loadDeploymentSkillsFromDirectories(dirs, { projectRoot: root, explicitlyConfigured: true }),
    ).rejects.toThrow(/Deployment skills directory not found/);
  });
});

async function writeLibrarySkill(
  root: string,
  key: string,
  name: string,
  metadata = 'metadata:\n  voices: [chat]\n  agents: false\n',
  body = 'Steps.',
): Promise<void> {
  const dir = path.join(root, 'people', key, 'skills', name);
  await fs.promises.mkdir(path.join(dir, 'references'), { recursive: true });
  await fs.promises.writeFile(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${DESCRIPTION}\n${metadata}---\n\n${body}\n`,
  );
  await fs.promises.writeFile(path.join(dir, 'references', 'notes.md'), `notes of ${key}`);
}

describe("each person's library (LOR-920)", () => {
  const env = (root: string): NodeJS.ProcessEnv => ({
    [DEPLOYMENT_SKILLS_DIR_ENV]: path.join(root, 'team'),
    [DEPLOYMENT_SKILLS_PEOPLE_DIR_ENV]: path.join(root, 'people'),
  });

  it("two people's skills of one name load side by side and each person resolves their own", async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, { skillsDir: 'team', name: 'team-one' });
    await writeLibrarySkill(root, 'alice', 'weekly-review', undefined, 'alice steps');
    await writeLibrarySkill(
      root,
      'bob',
      'weekly-review',
      'metadata:\n  voices: [coding]\n',
      'bob steps',
    );
    const registry = await initializeDeploymentSkills({ projectRoot: root, env: env(root) });

    const alice = registry.ids({ includeOwnerOnly: false, personKey: 'alice' });
    const bob = registry.ids({ includeOwnerOnly: false, personKey: 'bob' });
    const mine = registry.getByName('weekly-review', alice);
    const his = registry.getByName('weekly-review', bob);
    expect(mine?.body).toContain('alice steps');
    expect(mine?.sourceMetadata).toMatchObject({
      person: 'alice',
      voices: ['chat'],
      agents: false,
    });
    expect(mine?._id.toString()).toBe(
      new Types.ObjectId(
        crypto
          .createHash('sha1')
          .update('deployment-skill:person:alice:weekly-review')
          .digest('hex')
          .slice(0, 24),
      ).toString(),
    );
    expect(personSkillId('alice', 'weekly-review').toString()).toBe(mine?._id.toString());
    expect(his?.body).toContain('bob steps');
    expect(his?.sourceMetadata.voices).toEqual(['coding']);
    expect(mine?._id.toString()).not.toBe(his?._id.toString());
    expect(registry.getByName('weekly-review', [])).toBeNull();
    // the team skill has two files, each person's skill one: every id distinct
    const fileIds = new Set(
      registry.list().flatMap((skill) => skill.files.map((file) => file._id.toString())),
    );
    expect(fileIds.size).toBe(4);
    expect(registry.getFileByPath(mine!._id, 'references/notes.md')?.filepath).toContain('alice');
  });

  it("a person's library skill carries any file under its folder, and only that person sees it", async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, { skillsDir: 'team', name: 'team-one' });
    await writeLibrarySkill(root, 'alice', 'page-maker');
    await writeLibrarySkill(root, 'bob', 'other-skill');
    const dir = path.join(root, 'people', 'alice', 'skills', 'page-maker');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
    await fs.promises.mkdir(path.join(dir, 'scripts', 'lib'), { recursive: true });
    await fs.promises.mkdir(path.join(dir, 'templates'), { recursive: true });
    await fs.promises.mkdir(path.join(dir, 'assets'), { recursive: true });
    await fs.promises.writeFile(path.join(dir, 'scripts', 'check.sh'), '#!/bin/sh\necho ok\n');
    await fs.promises.writeFile(path.join(dir, 'scripts', 'lib', 'helper.py'), 'print("hi")\n');
    await fs.promises.writeFile(path.join(dir, 'templates', 'page.html'), '<p>page</p>\n');
    await fs.promises.writeFile(path.join(dir, 'taste-profile.md'), 'likes short pages');
    await fs.promises.writeFile(path.join(dir, 'assets', 'logo.png'), png);
    const registry = await initializeDeploymentSkills({ projectRoot: root, env: env(root) });

    const alice = registry.ids({ includeOwnerOnly: false, personKey: 'alice' });
    const bob = registry.ids({ includeOwnerOnly: false, personKey: 'bob' });
    const skill = registry.getByName('page-maker', alice)!;
    expect(skill.files.map((file) => file.relativePath)).toEqual([
      'assets/logo.png',
      'references/notes.md',
      'scripts/check.sh',
      'scripts/lib/helper.py',
      'taste-profile.md',
      'templates/page.html',
    ]);
    const byPath = (relativePath: string) => registry.getFileByPath(skill._id, relativePath)!;
    expect(byPath('scripts/check.sh').content).toContain('echo ok');
    expect(byPath('scripts/lib/helper.py').content).toContain('print("hi")');
    expect(byPath('templates/page.html').content).toContain('<p>page</p>');
    expect(byPath('taste-profile.md').content).toBe('likes short pages');
    expect(byPath('assets/logo.png').isBinary).toBe(true);
    for (const relativePath of [
      'scripts/check.sh',
      'scripts/lib/helper.py',
      'templates/page.html',
      'taste-profile.md',
    ]) {
      expect(byPath(relativePath).isBinary).toBeFalsy();
    }
    expect(byPath('scripts/check.sh').category).toBe('script');
    expect(byPath('scripts/lib/helper.py').category).toBe('script');
    expect(byPath('assets/logo.png').category).toBe('asset');
    expect(byPath('templates/page.html').category).toBe('other');
    expect(byPath('taste-profile.md').category).toBe('other');
    expect(registry.getByName('page-maker', bob)).toBeNull();
    expect(registry.getByName('page-maker', [])).toBeNull();
  });

  it("a person's skill named like a team skill is skipped for that person, with a warning", async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, { skillsDir: 'team', name: 'clash' });
    await writeLibrarySkill(root, 'alice', 'clash');
    await writeLibrarySkill(root, 'alice', 'fine');
    await writeLibrarySkill(root, 'bob', 'fine');
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const registry = await initializeDeploymentSkills({ projectRoot: root, env: env(root) });

    const clash = registry.list().filter((skill) => skill.name === 'clash');
    expect(clash).toHaveLength(1);
    expect(clash[0].sourceMetadata.person).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/"clash".*person alice/));
    expect(registry.list().filter((skill) => skill.name === 'fine')).toHaveLength(2);
    warn.mockRestore();
  });

  it("ids leaves out every other person's skills", async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, { skillsDir: 'team', name: 'team-one' });
    await writeLibrarySkill(root, 'alice', 'a-skill');
    await writeLibrarySkill(root, 'bob', 'b-skill');
    const registry = await initializeDeploymentSkills({ projectRoot: root, env: env(root) });
    const names = (ids: Types.ObjectId[]) => ids.map((id) => registry.getById(id)?.name).sort();

    expect(names(registry.ids({ includeOwnerOnly: false, personKey: 'alice' }))).toEqual([
      'a-skill',
      'team-one',
    ]);
    expect(names(registry.ids({ includeOwnerOnly: true, personKey: 'bob' }))).toEqual([
      'b-skill',
      'team-one',
    ]);
    expect(names(registry.ids({ includeOwnerOnly: false }))).toEqual(['team-one']);
    expect(
      names(mergeDeploymentSkillIds([], { includeOwnerOnly: false, personKey: 'alice' })),
    ).toEqual(['a-skill', 'team-one']);
    expect(names(getDeploymentSkillIds({ personKey: 'bob' }))).toEqual(['b-skill', 'team-one']);
  });

  it('a malformed person skill is skipped and does not stop the shared catalog or other people', async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, { skillsDir: 'team', name: 'team-one' });
    await writeLibrarySkill(root, 'alice', 'good');
    const broken = path.join(root, 'people', 'alice', 'skills', 'broken');
    await fs.promises.mkdir(broken, { recursive: true });
    await fs.promises.writeFile(path.join(broken, 'SKILL.md'), '---\nname: [unclosed\n---\n');
    await writeLibrarySkill(root, 'Not_A_Key', 'ignored');
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const registry = await initializeDeploymentSkills({ projectRoot: root, env: env(root) });

    expect(
      registry
        .list()
        .map((skill) => skill.name)
        .sort(),
    ).toEqual(['good', 'team-one']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('broken'));
    warn.mockRestore();
  });

  it("a person's skill named like a plugin skill is skipped for that person", async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, { skillsDir: 'team', name: 'team-one' });
    await writeDeploymentSkill(root, { skillsDir: 'plugin-src', name: 'plugin-skill' });
    const [pluginSkill] = (
      await loadDeploymentSkillsFromDirectories([path.join(root, 'plugin-src')], {
        projectRoot: root,
      })
    ).list();
    await writeLibrarySkill(root, 'alice', 'plugin-skill');
    await writeLibrarySkill(root, 'alice', 'fine');
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const registry = await loadDeploymentSkillsFromDirectories([path.join(root, 'team')], {
      projectRoot: root,
      peopleDirectory: path.join(root, 'people'),
      additionalSkills: [pluginSkill],
    });

    expect(registry.list().filter((skill) => skill.name === 'plugin-skill')).toHaveLength(1);
    expect(
      registry.list().find((skill) => skill.name === 'plugin-skill')?.sourceMetadata.person,
    ).toBeUndefined();
    expect(registry.list().some((skill) => skill.name === 'fine')).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/"plugin-skill".*person alice/));
    warn.mockRestore();
  });

  it('an absent people directory loads nothing', async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, { skillsDir: 'team', name: 'team-one' });
    const registry = await initializeDeploymentSkills({ projectRoot: root, env: env(root) });
    expect(registry.list().map((skill) => skill.name)).toEqual(['team-one']);
  });
});

describe('getDeploymentSkillDownloadStream', () => {
  async function loadGuide(): Promise<string> {
    const root = await makeTempRoot();
    const skillDir = await writeDeploymentSkill(root);
    await initializeDeploymentSkills({ projectRoot: root, env: {} });
    return path.join(skillDir, 'references', 'guide.txt');
  }

  it('streams a registered file that still exists', async () => {
    const guide = await loadGuide();

    const stream = await getDeploymentSkillDownloadStream(guide);

    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }
    expect(Buffer.concat(chunks).toString('utf8')).toBe('reference notes');
  });

  it('rejects when a registered file was deleted after the registry loaded', async () => {
    const guide = await loadGuide();
    await fs.promises.rm(guide);

    await expect(getDeploymentSkillDownloadStream(guide)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('rejects a path the registry does not know', async () => {
    const guide = await loadGuide();

    await expect(getDeploymentSkillDownloadStream(`${guide}.unregistered`)).rejects.toThrow(
      'Deployment skill file is not registered',
    );
  });

  it('keeps serving a file deleted after its stream was opened', async () => {
    const guide = await loadGuide();

    const stream = await getDeploymentSkillDownloadStream(guide);
    await fs.promises.rm(guide);

    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }
    expect(Buffer.concat(chunks).toString('utf8')).toBe('reference notes');
  });

  it('closes the file when the stream is destroyed before it is read', async () => {
    const guide = await loadGuide();

    const stream = (await getDeploymentSkillDownloadStream(guide)) as fs.ReadStream;
    const closed = new Promise<void>((resolve) => stream.once('close', () => resolve()));
    stream.destroy();

    await expect(closed).resolves.toBeUndefined();
  });
});

describe('loadDeploymentSkillsFromDirectory', () => {
  it('treats a missing default directory as an empty deployment catalog', async () => {
    const root = await makeTempRoot();
    const registry = await loadDeploymentSkillsFromDirectory(path.join(root, 'skill'), {
      projectRoot: root,
    });
    expect(registry.list()).toEqual([]);
  });

  it('fails startup validation when an explicitly configured directory is missing', async () => {
    const root = await makeTempRoot();
    await expect(
      loadDeploymentSkillsFromDirectory(path.join(root, 'missing-skills'), {
        projectRoot: root,
        explicitlyConfigured: true,
      }),
    ).rejects.toThrow(/Deployment skills directory not found/);
  });

  it('loads bundled skills and their files without touching the DB', async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, { name: 'analysis-kit', alwaysApply: true });

    const registry = await loadDeploymentSkillsFromDirectory(path.join(root, 'skill'), {
      projectRoot: root,
    });
    const [skill] = registry.list();

    expect(skill).toMatchObject({
      name: 'analysis-kit',
      description: DESCRIPTION,
      source: 'deployment',
      deployment: true,
      isPublic: true,
      alwaysApply: true,
      allowedTools: ['execute_code'],
      disableModelInvocation: true,
      userInvocable: false,
      authorName: 'Deployment',
      sourceMetadata: { deployment: true, directory: 'skill/analysis-kit' },
    });
    expect(skill.fileCount).toBe(2);
    expect(skill.files.map((file) => [file.relativePath, file.category])).toEqual([
      ['assets/pixel.bin', 'asset'],
      ['references/guide.txt', 'reference'],
    ]);
    expect(skill.files.find((file) => file.relativePath === 'references/guide.txt')).toMatchObject({
      source: 'deployment',
      content: 'reference notes',
      isBinary: false,
      mimeType: 'text/plain',
    });
    expect(skill.files.find((file) => file.relativePath === 'assets/pixel.bin')).toMatchObject({
      isBinary: true,
    });
  });

  it('loads a skill with an unrecognized frontmatter key and warns about it', async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, {
      name: 'unknown-key-frontmatter',
      frontmatter: [
        '---',
        'name: unknown-key-frontmatter',
        `description: ${DESCRIPTION}`,
        'unknown-key: nope',
        'references:',
        '  - references/guide.txt',
        '---',
        '',
        'Body',
      ].join('\n'),
    });
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

    const registry = await loadDeploymentSkillsFromDirectory(path.join(root, 'skill'), {
      projectRoot: root,
    });

    expect(registry.list().map((skill) => skill.name)).toEqual(['unknown-key-frontmatter']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('frontmatter.unknown-key'));
    warn.mockRestore();
  });

  it('canonicalizes recognized frontmatter key variants before deriving runtime fields', async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, {
      name: 'case-variant-frontmatter',
      frontmatter: [
        '---',
        'name: case-variant-frontmatter',
        `description: ${DESCRIPTION}`,
        'Allowed-Tools:',
        '  - execute_code',
        'User-Invocable: false',
        '---',
        '',
        'Body',
      ].join('\n'),
    });

    const registry = await loadDeploymentSkillsFromDirectory(path.join(root, 'skill'), {
      projectRoot: root,
    });

    expect(registry.list()[0]).toMatchObject({
      allowedTools: ['execute_code'],
      userInvocable: false,
      frontmatter: {
        'allowed-tools': ['execute_code'],
        'user-invocable': false,
      },
    });
  });

  it('rejects case-colliding recognized frontmatter keys at startup', async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, {
      name: 'case-collision-frontmatter',
      frontmatter: [
        '---',
        'name: case-collision-frontmatter',
        `description: ${DESCRIPTION}`,
        'allowed-tools:',
        '  - read_file',
        'Allowed-Tools:',
        '  - execute_code',
        '---',
        '',
        'Body',
      ].join('\n'),
    });

    await expect(
      loadDeploymentSkillsFromDirectory(path.join(root, 'skill'), { projectRoot: root }),
    ).rejects.toThrow(/both resolve to "allowed-tools"/);
  });

  it('rejects malformed SKILL.md frontmatter at startup', async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, {
      name: 'bad-frontmatter',
      frontmatter: [
        '---',
        'name: bad-frontmatter',
        `description: ${DESCRIPTION}`,
        'user-invocable: maybe',
        '---',
        '',
        'Body',
      ].join('\n'),
    });

    await expect(
      loadDeploymentSkillsFromDirectory(path.join(root, 'skill'), { projectRoot: root }),
    ).rejects.toThrow(/frontmatter\.user-invocable/);
  });

  it('validates bundled file paths at startup', async () => {
    const root = await makeTempRoot();
    const skillDir = await writeDeploymentSkill(root, { name: 'bad-path' });
    await fs.promises.writeFile(path.join(skillDir, 'references', 'bad path.txt'), 'bad');

    await expect(
      loadDeploymentSkillsFromDirectory(path.join(root, 'skill'), { projectRoot: root }),
    ).rejects.toThrow(/relativePath: Relative path contains invalid characters/);
  });

  it('rejects duplicate deployment skill names', async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, { folder: 'one', name: 'duplicate-name' });
    await writeDeploymentSkill(root, { folder: 'two', name: 'duplicate-name' });

    await expect(
      loadDeploymentSkillsFromDirectory(path.join(root, 'skill'), { projectRoot: root }),
    ).rejects.toThrow(/Duplicate deployment skill name "duplicate-name"/);
  });
});

describe('createDeploymentSkillMethods', () => {
  it('merges deployment skills into read paths while stripping them from DB calls', async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, {
      skillsDir: 'config/skills',
      name: 'analysis-kit',
      alwaysApply: true,
    });
    await initializeDeploymentSkills({
      projectRoot: root,
      env: { [DEPLOYMENT_SKILLS_DIR_ENV]: 'config/skills' },
    });

    const deploymentId = getDeploymentSkillIds()[0];
    const dbId = new Types.ObjectId();
    const dbAuthor = new Types.ObjectId();
    const dbSkill = {
      _id: dbId,
      name: 'db-skill',
      description: 'A persisted skill.',
      body: 'persisted body',
      author: dbAuthor,
      version: 3,
      fileCount: 0,
      updatedAt: new Date(0),
    };
    const base: DeploymentSkillBaseMethods = {
      getSkillById: jest.fn(async (id) => (id.toString() === dbId.toString() ? dbSkill : null)),
      getSkillByName: jest.fn(async (name) => (name === dbSkill.name ? dbSkill : null)),
      listSkillsByAccess: jest.fn(async () => ({
        skills: [dbSkill],
        has_more: false,
        after: null,
      })),
      listAlwaysApplySkills: jest.fn(async () => ({
        skills: [{ _id: dbId, name: 'db-always', body: 'db always', author: dbAuthor }],
        has_more: false,
        after: null,
      })),
      listSkillFiles: jest.fn(async () => []),
      getSkillFileByPath: jest.fn(async () => null),
      updateSkillFileContent: jest.fn(async () => undefined),
      updateSkillFileCodeEnvIds: jest.fn(async (updates) => ({
        matchedCount: updates.length,
        modifiedCount: updates.length,
      })),
    };

    const methods = createDeploymentSkillMethods(base);
    const mergedIds = mergeDeploymentSkillIds([dbId], { includeOwnerOnly: true });

    expect(mergedIds.map((id) => id.toString())).toEqual([
      dbId.toString(),
      deploymentId.toString(),
    ]);

    const deploymentSkill = await methods.getSkillById(deploymentId);
    expect(deploymentSkill).toMatchObject({ name: 'analysis-kit', source: 'deployment' });
    expect(base.getSkillById).not.toHaveBeenCalled();

    const listed = await methods.listSkillsByAccess?.({
      accessibleIds: mergedIds,
      limit: 10,
    });
    expect(listed?.skills.map((skill) => skill.name).sort()).toEqual(['analysis-kit', 'db-skill']);
    expect(base.listSkillsByAccess).toHaveBeenCalledWith({
      accessibleIds: [dbId],
      limit: 10,
    });

    const alwaysApply = await methods.listAlwaysApplySkills?.({
      accessibleIds: mergedIds,
      limit: 10,
    });
    expect(alwaysApply?.skills.map((skill) => skill.name).sort()).toEqual([
      'analysis-kit',
      'db-always',
    ]);
    expect(base.listAlwaysApplySkills).toHaveBeenCalledWith({
      accessibleIds: [dbId],
      limit: 10,
    });

    const files = await methods.listSkillFiles?.(deploymentId);
    expect(files?.map((file) => file.relativePath).sort()).toEqual([
      'assets/pixel.bin',
      'references/guide.txt',
    ]);
    const guideFile = files?.find((file) => file.relativePath === 'references/guide.txt');
    expect(guideFile?._id).toBeInstanceOf(Types.ObjectId);
    expect(guideFile?.skillId.toString()).toBe(deploymentId.toString());
    expect(guideFile).toMatchObject({
      file_id: expect.any(String),
      filename: 'guide.txt',
      source: 'deployment',
      mimeType: 'text/plain',
      bytes: 'reference notes'.length,
      category: 'reference',
      isExecutable: false,
      author: expect.any(Types.ObjectId),
    });
    expect(guideFile?.createdAt.getTime()).toEqual(expect.any(Number));
    expect(guideFile?.updatedAt.getTime()).toEqual(expect.any(Number));
    expect(guideFile).not.toHaveProperty('content');
    expect(base.listSkillFiles).not.toHaveBeenCalled();

    await methods.updateSkillFileContent?.(deploymentId, 'references/guide.txt', {
      content: 'updated content',
      isBinary: false,
    });
    const updatedFile = await methods.getSkillFileByPath?.(deploymentId, 'references/guide.txt');
    expect(updatedFile?.content).toBe('updated content');
    expect(base.updateSkillFileContent).not.toHaveBeenCalled();
    await methods.updateSkillFileContent?.(
      dbId,
      'references/db.txt',
      { content: 'db text' },
      'db-revision',
    );
    expect(base.updateSkillFileContent).toHaveBeenCalledWith(
      dbId,
      'references/db.txt',
      { content: 'db text' },
      'db-revision',
    );

    const codeEnvRef: CodeEnvRef = {
      kind: 'skill',
      id: deploymentId.toString(),
      version: 1,
      storage_session_id: 'storage-session',
      file_id: 'file-id',
    };
    const updateResult = await methods.updateSkillFileCodeEnvIds?.([
      { skillId: deploymentId, relativePath: 'references/guide.txt', codeEnvRef },
      { skillId: dbId, relativePath: 'references/db.txt', codeEnvRef },
    ]);

    expect(updateResult).toEqual({ matchedCount: 1, modifiedCount: 1 });
    expect(base.updateSkillFileCodeEnvIds).toHaveBeenCalledWith([
      { skillId: dbId, relativePath: 'references/db.txt', codeEnvRef },
    ]);
    expect(
      (await methods.getSkillFileByPath?.(deploymentId, 'references/guide.txt'))?.codeEnvRef,
    ).toEqual(codeEnvRef);
  });

  it('lets deployment skills shadow persisted skills with the same name', async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, {
      skillsDir: 'config/skills',
      name: 'analysis-kit',
      alwaysApply: true,
    });
    await initializeDeploymentSkills({
      projectRoot: root,
      env: { [DEPLOYMENT_SKILLS_DIR_ENV]: 'config/skills' },
    });

    const deploymentId = getDeploymentSkillIds()[0];
    const dbId = new Types.ObjectId();
    const otherId = new Types.ObjectId();
    const dbAuthor = new Types.ObjectId();
    const shadowedSkill = {
      _id: dbId,
      name: 'analysis-kit',
      description: 'A persisted duplicate skill.',
      body: 'persisted duplicate body',
      author: dbAuthor,
      version: 9,
      fileCount: 0,
      updatedAt: new Date(Date.now() + 60_000),
    };
    const otherSkill = {
      _id: otherId,
      name: 'db-skill',
      description: 'A persisted non-duplicate skill.',
      body: 'persisted body',
      author: dbAuthor,
      version: 1,
      fileCount: 0,
      updatedAt: new Date(0),
    };
    const base: DeploymentSkillBaseMethods = {
      getSkillByName: jest.fn(async (name) => (name === shadowedSkill.name ? shadowedSkill : null)),
      listSkillsByAccess: jest.fn(async () => ({
        skills: [shadowedSkill, otherSkill],
        has_more: false,
        after: null,
      })),
      listAlwaysApplySkills: jest.fn(async () => ({
        skills: [
          {
            _id: dbId,
            name: shadowedSkill.name,
            body: shadowedSkill.body,
            author: dbAuthor,
            updatedAt: shadowedSkill.updatedAt,
          },
          {
            _id: otherId,
            name: 'db-always',
            body: 'db always',
            author: dbAuthor,
            updatedAt: otherSkill.updatedAt,
          },
        ],
        has_more: false,
        after: null,
      })),
    };

    const methods = createDeploymentSkillMethods(base);
    const mergedIds = mergeDeploymentSkillIds([dbId, otherId], { includeOwnerOnly: true });
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

    const byName = await methods.getSkillByName?.(shadowedSkill.name, mergedIds, {
      preferUserInvocable: true,
    });
    expect(byName).toMatchObject({
      _id: deploymentId,
      name: shadowedSkill.name,
      source: 'deployment',
    });
    expect(base.getSkillByName).not.toHaveBeenCalled();

    const listed = await methods.listSkillsByAccess?.({
      accessibleIds: mergedIds,
      limit: 10,
    });
    expect(listed?.skills.map((skill) => [skill.name, skill._id.toString()]).sort()).toEqual([
      ['analysis-kit', deploymentId.toString()],
      ['db-skill', otherId.toString()],
    ]);

    await methods.listSkillsByAccess?.({
      accessibleIds: mergedIds,
      limit: 10,
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('persisted list skill row(s) shadowed'),
    );

    const alwaysApply = await methods.listAlwaysApplySkills?.({
      accessibleIds: mergedIds,
      limit: 10,
    });
    expect(alwaysApply?.skills.map((skill) => [skill.name, skill._id.toString()]).sort()).toEqual([
      ['analysis-kit', deploymentId.toString()],
      ['db-always', otherId.toString()],
    ]);

    await methods.listAlwaysApplySkills?.({
      accessibleIds: mergedIds,
      limit: 10,
    });
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('persisted always-apply skill row(s) shadowed'),
    );
    warnSpy.mockRestore();
  });

  it('preserves pagination when an always-apply DB page only contains shadowed skills', async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, {
      skillsDir: 'config/skills',
      name: 'analysis-kit',
      alwaysApply: false,
    });
    await initializeDeploymentSkills({
      projectRoot: root,
      env: { [DEPLOYMENT_SKILLS_DIR_ENV]: 'config/skills' },
    });

    const dbId = new Types.ObjectId();
    const nextId = new Types.ObjectId();
    const dbAuthor = new Types.ObjectId();
    const shadowedUpdatedAt = new Date('2026-01-02T00:00:00.000Z');
    const shadowedSkill = {
      _id: dbId,
      name: 'analysis-kit',
      body: 'persisted duplicate body',
      author: dbAuthor,
    };
    const nextSkill = {
      _id: nextId,
      name: 'db-next',
      body: 'next persisted body',
      author: dbAuthor,
    };
    const shadowedCursor = encodeTestCursor({ _id: dbId, updatedAt: shadowedUpdatedAt });
    const base: DeploymentSkillBaseMethods = {
      listAlwaysApplySkills: jest.fn(async (params) => {
        if (params.cursor) {
          return {
            skills: [nextSkill],
            has_more: false,
            after: null,
          };
        }
        return {
          skills: [shadowedSkill],
          has_more: true,
          after: shadowedCursor,
        };
      }),
    };

    const methods = createDeploymentSkillMethods(base);
    const mergedIds = mergeDeploymentSkillIds([dbId, nextId], { includeOwnerOnly: true });
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

    const first = await methods.listAlwaysApplySkills?.({
      accessibleIds: mergedIds,
      limit: 1,
    });
    expect(first?.skills).toEqual([]);
    expect(first?.has_more).toBe(true);
    expect(first?.after).toBe(shadowedCursor);

    const second = await methods.listAlwaysApplySkills?.({
      accessibleIds: mergedIds,
      limit: 1,
      cursor: first?.after,
    });
    expect(second?.skills.map((skill) => skill.name)).toEqual(['db-next']);
    expect(second?.has_more).toBe(false);
    expect(base.listAlwaysApplySkills).toHaveBeenNthCalledWith(2, {
      accessibleIds: [dbId, nextId],
      limit: 1,
      cursor: first?.after,
    });
    warnSpy.mockRestore();
  });

  it('waits to return older deployment rows until the DB page boundary advances', async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, {
      skillsDir: 'config/skills',
      name: 'analysis-kit',
      alwaysApply: false,
      // Older than every DB row below, so the order never depends on the day the test runs.
      modifiedAt: new Date('2026-11-30T00:00:00.000Z'),
    });
    await initializeDeploymentSkills({
      projectRoot: root,
      env: { [DEPLOYMENT_SKILLS_DIR_ENV]: 'config/skills' },
    });

    const hiddenId = new Types.ObjectId();
    const visibleId = new Types.ObjectId();
    const nextId = new Types.ObjectId();
    const dbAuthor = new Types.ObjectId();
    const hiddenSkill = {
      _id: hiddenId,
      name: 'analysis-kit',
      description: 'A persisted duplicate skill.',
      author: dbAuthor,
      version: 1,
      fileCount: 0,
      updatedAt: new Date('2026-12-03T00:00:00.000Z'),
    };
    const visibleSkill = {
      _id: visibleId,
      name: 'db-visible',
      description: 'A visible persisted skill.',
      author: dbAuthor,
      version: 1,
      fileCount: 0,
      updatedAt: new Date('2026-12-02T00:00:00.000Z'),
    };
    const nextSkill = {
      _id: nextId,
      name: 'db-next',
      description: 'The next persisted skill.',
      author: dbAuthor,
      version: 1,
      fileCount: 0,
      updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    };
    const visibleCursor = encodeTestCursor({
      _id: visibleId,
      updatedAt: visibleSkill.updatedAt,
    });
    const base: DeploymentSkillBaseMethods = {
      listSkillsByAccess: jest.fn(async (params) => {
        if (params.cursor) {
          return {
            skills: [nextSkill],
            has_more: false,
            after: null,
          };
        }
        return {
          skills: [hiddenSkill, visibleSkill],
          has_more: true,
          after: visibleCursor,
        };
      }),
    };

    const methods = createDeploymentSkillMethods(base);
    const mergedIds = mergeDeploymentSkillIds([hiddenId, visibleId, nextId], {
      includeOwnerOnly: true,
    });
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

    const first = await methods.listSkillsByAccess?.({
      accessibleIds: mergedIds,
      limit: 2,
    });
    expect(first?.skills.map((skill) => skill.name)).toEqual(['db-visible']);
    expect(first?.has_more).toBe(true);
    expect(first?.after).toBe(visibleCursor);

    const second = await methods.listSkillsByAccess?.({
      accessibleIds: mergedIds,
      limit: 2,
      cursor: first?.after,
    });
    expect(second?.skills.map((skill) => skill.name)).toEqual(['db-next', 'analysis-kit']);
    expect(second?.has_more).toBe(false);
    warnSpy.mockRestore();
  });
});

describe('owner-only deployment skills (learned skills)', () => {
  async function loadTwoTrees() {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, { skillsDir: 'product', name: 'product-manners' });
    await writeDeploymentSkill(root, { skillsDir: 'learned', name: 'sending-existing-draft' });
    const env = {
      [DEPLOYMENT_SKILLS_DIR_ENV]: 'product:learned',
      [DEPLOYMENT_SKILLS_OWNER_DIRS_ENV]: 'learned',
    };
    await initializeDeploymentSkills({ projectRoot: root, env });
    return { root, env };
  }

  it('marks the skills of the owner directories and leaves the others alone', async () => {
    await loadTwoTrees();
    const byName = Object.fromEntries(
      getDeploymentSkillRegistry()
        .list()
        .map((skill) => [skill.name, skill.sourceMetadata.ownerOnly]),
    );
    expect(byName).toEqual({ 'product-manners': undefined, 'sending-existing-draft': true });
  });

  it('leaves the learned skills out of the ids when the caller is not the owner or an administrator', async () => {
    await loadTwoTrees();
    const dbId = new Types.ObjectId();
    const member = mergeDeploymentSkillIds([dbId], { includeOwnerOnly: false });
    const owner = mergeDeploymentSkillIds([dbId], { includeOwnerOnly: true });
    const names = (ids: Types.ObjectId[]) =>
      [...getDeploymentSkillRegistry().namesByAccess(ids)].sort();
    expect(names(member)).toEqual(['product-manners']);
    expect(names(owner)).toEqual(['product-manners', 'sending-existing-draft']);
    expect(getDeploymentSkillIds({ includeOwnerOnly: false })).toHaveLength(1);
  });

  it('cannot read a learned skill by name, nor list it, with the member ids', async () => {
    await loadTwoTrees();
    const methods = createDeploymentSkillMethods<DeploymentSkillBaseMethods>({});
    const member = mergeDeploymentSkillIds([], { includeOwnerOnly: false });
    const owner = mergeDeploymentSkillIds([], { includeOwnerOnly: true });
    expect(await methods.getSkillByName?.('sending-existing-draft', member)).toBeNull();
    expect(await methods.getSkillByName?.('product-manners', member)).toMatchObject({
      name: 'product-manners',
    });
    expect(await methods.getSkillByName?.('sending-existing-draft', owner)).toMatchObject({
      name: 'sending-existing-draft',
    });
    const listed = await methods.listSkillsByAccess?.({ accessibleIds: member, limit: 10 });
    expect(listed?.skills.map((skill) => skill.name)).toEqual(['product-manners']);
  });

  it("gives a member the team's skills, which sit inside the learned directory, and still hides the learned ones (LOR-707)", async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, { skillsDir: 'product', name: 'product-manners' });
    // The real layout: the team's directory is a directory of the learned working copy, listed on its own and NOT as an owner directory.
    await writeDeploymentSkill(root, { skillsDir: 'learned/team', name: 'greeting-new-clients' });
    await writeDeploymentSkill(root, { skillsDir: 'learned', name: 'sending-existing-draft' });
    await initializeDeploymentSkills({
      projectRoot: root,
      env: {
        [DEPLOYMENT_SKILLS_DIR_ENV]: 'product:learned/team:learned',
        [DEPLOYMENT_SKILLS_OWNER_DIRS_ENV]: 'learned',
      },
    });
    const names = (ids: Types.ObjectId[]) =>
      [...getDeploymentSkillRegistry().namesByAccess(ids)].sort();
    expect(names(mergeDeploymentSkillIds([], { includeOwnerOnly: false }))).toEqual([
      'greeting-new-clients',
      'product-manners',
    ]);
    expect(names(mergeDeploymentSkillIds([], { includeOwnerOnly: true }))).toEqual([
      'greeting-new-clients',
      'product-manners',
      'sending-existing-draft',
    ]);
    const methods = createDeploymentSkillMethods<DeploymentSkillBaseMethods>({});
    const member = mergeDeploymentSkillIds([], { includeOwnerOnly: false });
    expect(await methods.getSkillByName?.('greeting-new-clients', member)).toMatchObject({
      name: 'greeting-new-clients',
    });
    expect(await methods.getSkillByName?.('sending-existing-draft', member)).toBeNull();
  });

  it('marks nothing when no owner directory is configured', async () => {
    const root = await makeTempRoot();
    await writeDeploymentSkill(root, { skillsDir: 'learned', name: 'sending-existing-draft' });
    await initializeDeploymentSkills({
      projectRoot: root,
      env: { [DEPLOYMENT_SKILLS_DIR_ENV]: 'learned' },
    });
    expect(getDeploymentSkillIds({ includeOwnerOnly: false })).toHaveLength(1);
  });
});
