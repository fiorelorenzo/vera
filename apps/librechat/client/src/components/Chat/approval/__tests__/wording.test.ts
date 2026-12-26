import it from '~/locales/it/translation.json';
import { APPROVAL_DECLINED_FOR_MODEL, approvalDeclinedReason } from 'librechat-data-provider';
import { declinedWording } from '../wording';

const localizeWith =
  (table: Record<string, string>) => (key: string, values?: Record<string, string | number>) =>
    (table[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, name) => String(values?.[name] ?? ''));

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
