import english from '~/locales/en/translation.json';
import italian from '~/locales/it/translation.json';

/**
 * LOR-1052, LOR-1042 (docs/design/DECISIONS.md, 2026-12-01, "Coding agents in the chat"): one word per concept, in both languages.
 * A person reads Ferma, Scrivi all'agente, Agente di supporto, Fermato, Non riuscito and Riprova, and never run, worker, dispatch or
 * steer for a coding agent or the support agents inside a conversation. The composer's own steering strings are another card's.
 */
const locales: Record<'en' | 'it', Record<string, string>> = { en: english, it: italian };

/** The families this card's words cover: the background tools, the support agents, the coding agent's panel and its notices. */
const FAMILY =
  /^com_ui_(background_tasks|subagent|agent_subagents|context_subagents|wakeup_|agents_|agent_(transcript|controls|stop|write|retry|outcome|pr_|report|history|changes|file|action|helper|plan|ask|person)|tenant_task|tenant_run)/;

const ownKeys = (table: Record<string, string>) => Object.keys(table).filter((k) => FAMILY.test(k));

describe.each(['en', 'it'] as const)('the agent vocabulary in %s', (name) => {
  const table = locales[name];

  it('has no subagent, in any key of either family or anywhere else', () => {
    const found = Object.entries(table).filter(([, v]) => /sub-?agent|sotto-?agent/i.test(v));
    expect(found.map(([k]) => k)).toEqual([]);
  });

  it('has no steer or guida in the agent families', () => {
    const found = ownKeys(table).filter((k) => /\bsteer\w*|\bguid\w*/i.test(table[k]));
    expect(found).toEqual([]);
  });

  it('says dispatch, worker and run for nobody to read', () => {
    const found = ownKeys(table).filter((k) =>
      /\bdispatch\w*|\bworker\w*|\bdispatched\b/i.test(table[k]),
    );
    expect(found).toEqual([]);
  });

  it('has one word for stopping: no Cancel, Interrupt, Annulla attività, Interrompi or Arresto beside Stop and Ferma', () => {
    const old =
      name === 'en'
        ? /\bcancel\w*|\binterrupt\w*|\bstop task\b/i
        : /annull\w* attivit|annullat\w*|\binterromp\w*|\binterrott\w*|\barresto\b|ferma l'attività/i;
    const found = Object.keys(table).filter(
      (k) =>
        /^com_ui_(background_tasks|subagent|wakeup_|agents_state|agents_card)/.test(k) &&
        old.test(table[k]),
    );
    expect(found).toEqual([]);
  });

  it('names the background tray for what it holds: tools, not tasks or activities', () => {
    expect(table.com_ui_background_tasks).toBe(
      name === 'en' ? 'Background tools' : 'Strumenti in background',
    );
    const found = Object.keys(table)
      .filter((k) => k.startsWith('com_ui_background_tasks') || k.startsWith('com_ui_wakeup_task'))
      .filter((k) => (name === 'en' ? /\btasks?\b/i : /\battivit/i).test(table[k]));
    expect(found).toEqual([]);
  });

  it('words the states that end an assignment with their adopted names', () => {
    expect(table.com_ui_agents_state_stopped).toBe(name === 'en' ? 'Stopped' : 'Fermato');
    expect(table.com_ui_agents_state_failed).toBe(name === 'en' ? 'Failed' : 'Non riuscito');
    expect(table.com_ui_agent_stop).toBe(
      name === 'en' ? 'Stop the assignment' : "Ferma l'incarico",
    );
    expect(table.com_ui_agent_write).toBe(
      name === 'en' ? 'Write to the agent' : "Scrivi all'agente",
    );
    expect(table.com_ui_agent_retry).toBe(name === 'en' ? 'Try again' : 'Riprova');
    expect(table.com_ui_agent_subagents).toBe(
      name === 'en' ? 'Support agents' : 'Agenti di supporto',
    );
  });

  it('uses no em dash, no guillemet and no emoji in what this card added', () => {
    const added = ownKeys(table).filter((k) =>
      /^com_ui_agent_(controls|stop|write|retry|outcome|pr_|report|history|changes|file|action)|^com_ui_agents_card_line_(question|permission)_blank/.test(
        k,
      ),
    );
    expect(added.length).toBeGreaterThan(30);
    for (const k of added) {
      expect(table[k]).not.toMatch(/[\u2014\u00ab\u00bb]|\p{Extended_Pictographic}/u);
    }
  });
});

describe('the wait line of a launch card is built from separate keys', () => {
  it.each(['en', 'it'] as const)(
    'in %s a blank sentence carries no argument and no colon, and the other carries both',
    (name) => {
      const table = locales[name];
      for (const base of [
        'com_ui_agents_card_line_question',
        'com_ui_agents_card_line_permission',
      ]) {
        expect(table[`${base}_blank`]).toBeDefined();
        expect(table[`${base}_blank`]).not.toMatch(/[:{]/);
        expect(table[base]).toMatch(/\{\{0\}\}/);
      }
    },
  );
});
