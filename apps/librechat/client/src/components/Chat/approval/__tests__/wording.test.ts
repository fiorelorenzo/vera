import it from '~/locales/it/translation.json';
import en from '~/locales/en/translation.json';
import {
  APPROVAL_DECLINED_FOR_MODEL,
  APPROVAL_UNREADABLE_CALL,
  APPROVAL_SHARED_PAGE,
  approvalDeclinedReason,
} from 'librechat-data-provider';
import { approvalWording, declinedWording, fileApprovalWording } from '../wording';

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

  test('a write to a shared project page says who reads it', () => {
    const wording = approvalWording(
      'write_project_page_mcp_projects',
      servers,
      english,
      APPROVAL_SHARED_PAGE,
    );
    expect(wording?.title).toBe('Write to a shared project page');
    expect(wording?.description).toContain('Everyone this project is shared with');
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

  test('a call that asks because it could not be read is not called a change', () => {
    const reason = `\`call_mcp_notes\` runs without approval except for some calls, and ${APPROVAL_UNREADABLE_CALL} (method: missing).`;
    for (const [localize, change] of [
      [english, /This changes/],
      [italian, /Questa azione cambia/],
    ] as const) {
      const wording = approvalWording('call_mcp_notes', servers, localize, reason);
      expect(wording?.description).not.toMatch(change);
      expect(wording?.description).toContain('notes');
      expect(wording?.description).not.toMatch(/_mcp_|missing/);
      expect(approvalWording('call_mcp_notes', servers, localize, 'listed')?.description).toMatch(
        change,
      );
    }
  });

  test('an argument that quotes the marker does not hide a change', () => {
    const reason = `\`call_mcp_notes\` runs without approval except for some calls, and this call is one of them (url: "https://example.com/${APPROVAL_UNREADABLE_CALL}").`;
    expect(approvalWording('call_mcp_notes', servers, english, reason)?.description).toMatch(
      /This changes/,
    );
  });

  test('a call that is not an MCP tool is not reworded', () => {
    expect(approvalWording('bash_tool', servers, english)).toBeNull();
  });
});

describe('fileApprovalWording', () => {
  const italian = localizeWith(it as Record<string, string>) as never;
  const english = localizeWith(en as Record<string, string>) as never;

  test('a create_file says which file it writes, from the arguments as an object or as the stored JSON', () => {
    const sentence = fileApprovalWording('create_file', { path: '/tmp/check.py' }, english);
    expect(sentence).toContain('creates the file /tmp/check.py');
    expect(sentence).toContain('has not happened yet');
    expect(
      fileApprovalWording('create_file', '{"path":"/tmp/check.py","content":"x"}', english),
    ).toBe(sentence);
  });

  test('an edit_file says it changes the file, in Italian for an Italian UI', () => {
    expect(fileApprovalWording('edit_file', { path: 'skills/a/SKILL.md' }, italian)).toContain(
      'modifica il file skills/a/SKILL.md',
    );
  });

  test('a long path is cut, and a call with no readable path or another tool is not reworded', () => {
    const cut = fileApprovalWording('create_file', { path: `/tmp/${'a'.repeat(300)}` }, english);
    expect(cut?.length).toBeLessThan(400);
    expect(fileApprovalWording('create_file', '{not json', english)).toBeNull();
    expect(fileApprovalWording('create_file', { content: 'x' }, english)).toBeNull();
    expect(fileApprovalWording('bash_tool', { path: '/tmp/x' }, english)).toBeNull();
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
