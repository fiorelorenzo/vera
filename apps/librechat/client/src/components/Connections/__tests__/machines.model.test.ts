import {
  DAY_MS,
  agentGaps,
  agentInitials,
  agentName,
  connectCommand,
  machineState,
  receivedFlags,
} from '../machines/model';
import { manualBlocks } from '../machines/manual';
import type { Machine } from '../machines/model';

const NOW = Date.parse('2026-11-20T12:00:00Z');
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const ALL = { memory: true, skills: true, rules: true, connectors: true };

const machine = (over: Partial<Machine> = {}): Machine => ({
  id: 'devbox',
  name: 'devbox',
  os: 'Linux',
  hostname: 'dev',
  createdAt: iso(5 * DAY_MS),
  lastSeenAt: iso(60_000),
  lastSyncAt: iso(120_000),
  clientVersion: '0.1.0',
  agents: [{ name: 'omp', configured: ALL }],
  receives: ALL,
  keyPrefix: 'vm_1a2b3c4d',
  memoryOnly: false,
  revokedAt: null,
  skills: null,
  revision: null,
  hooks: { 'reflect-gate': true, 'gmail-format-guard': true, 'ui-render-reminder': true },
  hookStates: [],
  hooksChangedAt: null,
  ...over,
});

describe('machineState', () => {
  it('is in sync when it synced within the day and every agent has what it should', () => {
    expect(machineState(machine(), NOW)).toBe('synced');
  });

  it('is stopped once a day has passed without a sync', () => {
    expect(machineState(machine({ lastSyncAt: iso(DAY_MS + 1000) }), NOW)).toBe('stale');
    expect(machineState(machine({ lastSyncAt: iso(DAY_MS - 1000) }), NOW)).toBe('synced');
  });

  it('has not synced yet when it is new, and is stopped when it never did in a day', () => {
    expect(machineState(machine({ lastSyncAt: null, createdAt: iso(60_000) }), NOW)).toBe('new');
    expect(machineState(machine({ lastSyncAt: null, createdAt: iso(2 * DAY_MS) }), NOW)).toBe(
      'stale',
    );
  });

  it('needs attention when an agent it found lacks something it should receive', () => {
    const lacking = machine({
      agents: [{ name: 'codex', configured: { memory: true, skills: false, rules: true } }],
    });
    expect(machineState(lacking, NOW)).toBe('attention');
    expect(agentGaps(lacking).map((agent) => agent.name)).toEqual(['codex']);
    // What it was not asked for is not a gap.
    const memoryOnlyAsk = machine({
      receives: { memory: true, skills: false, rules: false },
      agents: [{ name: 'codex', configured: { memory: true, skills: false, rules: false } }],
    });
    expect(machineState(memoryOnlyAsk, NOW)).toBe('synced');
  });

  it('treats connectors like the other flags, and a missing value as not received', () => {
    const noConnectors = { memory: true, skills: true, rules: true };
    const lacking = machine({
      agents: [{ name: 'codex', configured: noConnectors }],
    });
    expect(agentGaps(lacking).map((agent) => agent.name)).toEqual(['codex']);
    expect(machineState(lacking, NOW)).toBe('attention');
    // An older machine, with no connectors field, asks for none and has none.
    const older = machine({
      receives: noConnectors,
      agents: [{ name: 'codex', configured: noConnectors }],
    });
    expect(agentGaps(older)).toEqual([]);
    expect(receivedFlags(noConnectors)).toEqual(['memory', 'skills', 'rules']);
    expect(receivedFlags(ALL)).toEqual(['memory', 'skills', 'rules', 'connectors']);
  });

  it('is memory only for a memory key, whatever else it says', () => {
    expect(machineState(machine({ memoryOnly: true, lastSyncAt: null }), NOW)).toBe('memory-only');
  });

  it('is revoked once the key was refused, over every other state but memory only', () => {
    const revokedAt = iso(60_000);
    expect(machineState(machine({ revokedAt }), NOW)).toBe('revoked');
    expect(machineState(machine({ revokedAt, lastSyncAt: null }), NOW)).toBe('revoked');
    expect(machineState(machine({ revokedAt, lastSyncAt: iso(3 * DAY_MS) }), NOW)).toBe('revoked');
    expect(machineState(machine({ revokedAt, memoryOnly: true }), NOW)).toBe('memory-only');
  });
});

describe('words and times', () => {
  it('names an agent as its makers write it, and keeps one it does not know', () => {
    expect(agentName('omp')).toBe('omp');
    expect(agentName('aider')).toBe('aider');
    expect(agentInitials('aider')).toBe('AI');
  });
});

describe('the command and the manual blocks', () => {
  it('carries the ticket and the origin of this installation, never a key', () => {
    expect(connectCommand('https://assistant.example.com', 'vt_abc')).toBe(
      'sh -c "$(curl -fsSL https://assistant.example.com/connect.sh)" -- vt_abc',
    );
  });

  it('writes only what the person chose, through the relay, with the key left as a placeholder', () => {
    const all = manualBlocks('https://assistant.example.com', '/api/machines/remote', ALL);
    expect(all.map((block) => block.id)).toEqual(['omp']);
    const text = all.map((block) => block.text).join('\n');
    expect(text).toContain('apiUrl: https://assistant.example.com/api/machines/remote/memory');
    expect(text).toContain('<key>');
    expect(text).not.toMatch(/vm_[a-f0-9]{8}/);
    /** The paths the client (`packages/connect/vera.mjs`) uses: the tree through its `current` link, and the key file it writes. */
    expect(text).toContain('- ~/.local/share/vera/current/skills');
    expect(text).toContain('@~/.local/share/vera/current/rules.md');

    const rulesOnly = manualBlocks('https://assistant.example.com', '/api/machines/remote', {
      memory: false,
      skills: false,
      rules: true,
    });
    expect(rulesOnly.map((block) => block.text).join('\n')).not.toContain('memory');
    expect(rulesOnly).toHaveLength(1);
  });
});
