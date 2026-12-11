import fs from 'fs';
import os from 'os';
import path from 'path';
import { fillPersonRules } from '../personRules';

const RENDERED = [
  'You are Aria.',
  '',
  '=== BLOCK 1: THE RULES THAT HOLD REGARDLESS ===',
  '',
  '<!-- assistant:rules -->',
  'Default rules.',
  '<!-- /assistant:rules -->',
  '',
  '=== BLOCK 2: WHO YOU ARE WORKING FOR ===',
  '',
  '<!-- assistant:profile -->',
  'Default profile.',
  '',
  '<!-- /assistant:profile -->',
  '',
  '=== BLOCK 3: HOW YOUR MEMORY WORKS ===',
  '',
  'Memory.',
].join('\n');

const TODAYS = RENDERED.replace(/^<!-- \/?assistant:(?:rules|profile) -->\n/gm, '').replace(
  /\n{3,}/g,
  '\n\n',
);

let dir: string;
const env = () => ({ DEPLOYMENT_SKILLS_PEOPLE_DIR: dir });
const write = (key: string, file: string, text: string) => {
  const target = path.join(dir, key, 'rules', file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'person-rules-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('fillPersonRules (LOR-920)', () => {
  it("with no rules files the instructions are today's, without markers", async () => {
    const out = await fillPersonRules(RENDERED, { id: 'alice' }, env());
    expect(out).toBe(TODAYS);
    expect(out).not.toContain('assistant:');
    expect(await fillPersonRules(RENDERED, { id: 'alice' }, {})).toBe(TODAYS);
    expect(await fillPersonRules(RENDERED, undefined, env())).toBe(TODAYS);
  });

  it("a person's rules replace the rules block for that person only", async () => {
    write('alice', 'rules.md', 'Alice rules.\n');
    write('alice', 'writing.md', 'Alice writing.\n');
    write('alice', 'profile.md', 'Alice profile.\n');
    write('bob', 'rules.md', '   \n');
    const alice = await fillPersonRules(RENDERED, { id: 'Alice' }, env());
    expect(alice).toContain('Alice rules.\n\nAlice writing.\n');
    expect(alice).toContain('Alice profile.\n');
    expect(alice).not.toMatch(/Default (rules|profile)/);
    expect(alice).not.toContain('assistant:');
    expect(alice).toContain('Memory.');
    const bob = await fillPersonRules(RENDERED, { id: 'bob' }, env());
    expect(bob).toBe(TODAYS);
  });

  it('keeps a default block whose file is missing, and re-reads a changed file', async () => {
    write('alice', 'profile.md', 'First.');
    expect(await fillPersonRules(RENDERED, { id: 'alice' }, env())).toContain('First.');
    const file = path.join(dir, 'alice', 'rules', 'profile.md');
    fs.writeFileSync(file, 'Second one.');
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    const out = await fillPersonRules(RENDERED, { id: 'alice' }, env());
    expect(out).toContain('Second one.');
    expect(out).toContain('Default rules.');
  });

  it('never treats an unsafe id as a path and leaves unmarked text alone', async () => {
    write('alice', 'rules.md', 'Alice rules.');
    expect(await fillPersonRules(RENDERED, { id: '../alice' }, env())).toBe(TODAYS);
    expect(await fillPersonRules('plain text', { id: 'alice' }, env())).toBe('plain text');
  });
});
