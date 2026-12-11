import it from '~/locales/it/translation.json';
import en from '~/locales/en/translation.json';
import { APPROVAL_DECLINED_FOR_MODEL, approvalDeclinedReason } from 'librechat-data-provider';
import { approvalWording, declinedWording } from '../wording';

const localizeWith =
  (table: Record<string, string>) => (key: string, values?: Record<string, string | number>) =>
    (table[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, name) => String(values?.[name] ?? ''));

const servers = {
  'team-memory': { title: 'Memoria del team', groupMemory: true },
  notes: {},
} as never;

describe('approvalWording', () => {
  const italian = localizeWith(it as Record<string, string>) as never;
  const english = localizeWith(en as Record<string, string>) as never;

  test('reads in Italian, names the server and never shows the tool id', () => {
    const wording = approvalWording('retain_mcp_team-memory', servers, italian);
    expect(wording?.title).toBe('Modifica in Memoria del team');
    expect(wording?.description).toContain('Memoria del team');
    expect(wording?.description).toContain('condiviso con tutti su questa installazione');
    expect(`${wording?.title} ${wording?.description}`).not.toMatch(/retain|_mcp_/);
  });

  test('reads in English for an English UI', () => {
    const wording = approvalWording('retain_mcp_team-memory', servers, english);
    expect(wording?.title).toBe('Change in Memoria del team');
    expect(wording?.description).toContain('shared with everyone on this installation');
  });

  test('a server that is not group memory says nothing about sharing, and an untitled one is worded from its id', () => {
    const wording = approvalWording('save_note_mcp_notes', servers, english);
    expect(wording?.title).toBe('Change in notes');
    expect(wording?.description).not.toContain('shared');
  });

  test('a call that is not an MCP tool is not reworded', () => {
    expect(approvalWording('bash_tool', servers, english)).toBeNull();
  });
});

describe('declinedWording', () => {
  const italian = localizeWith(it as Record<string, string>) as never;

  test('a declined browser click reads in Italian, not as what the model was told', () => {
    const line = declinedWording(`Blocked: ${APPROVAL_DECLINED_FOR_MODEL}`, italian);
    expect(line).toBe('Hai risposto no a questa azione nella chat. Non è stata eseguita.');
    expect(line).not.toMatch(/person answered|Do not retry|_mcp_|click_/);
  });

  test('keeps what the person typed', () => {
    expect(declinedWording(`Blocked: ${approvalDeclinedReason('altro cliente')}`, italian)).toBe(
      'Hai risposto no a questa azione nella chat e hai aggiunto: "altro cliente". Non è stata eseguita.',
    );
  });

  test('any other result is shown as it is', () => {
    expect(declinedWording('Blocked: the guard refused', italian)).toBeNull();
  });
});
