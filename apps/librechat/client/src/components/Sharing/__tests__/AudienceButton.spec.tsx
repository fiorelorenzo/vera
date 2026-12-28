import { render, screen } from '@testing-library/react';
import { PrincipalType } from 'librechat-data-provider';
import type { TPrincipal } from 'librechat-data-provider';
import type { Audience } from '../audience';
import AudienceButton from '../AudienceButton';
import { audienceOf } from '../audience';
import '@testing-library/jest-dom';

/** The English strings, with their interpolation and plural, as the person reads them. */
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const strings = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, options?: Record<string, unknown>) => {
      const plural = `${key}_${options?.count === 1 ? 'one' : 'other'}`;
      const text = strings[key] ?? strings[plural] ?? key;
      return text.replace(/{{(\w+)}}/g, (_match, name: string) => String(options?.[name]));
    },
  };
});
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { sharedLinksAdminRoleName: 'Studio admins' } }),
}));

const marta: TPrincipal = { type: PrincipalType.USER, id: 'marta', name: 'Marta' };
const luca: TPrincipal = { type: PrincipalType.USER, id: 'luca', name: 'Luca' };
const sara: TPrincipal = { type: PrincipalType.USER, id: 'sara', name: 'Sara' };
const admins: TPrincipal = {
  type: PrincipalType.ROLE,
  id: 'ADMIN',
  idOnTheSource: 'ADMIN',
  name: 'ADMIN',
};

const draw = (audience: Audience) => render(<AudienceButton audience={audience} name="Atlas" />);

describe('AudienceButton', () => {
  it.each<[string, Audience, string]>([
    ['nobody else', audienceOf({}), 'Only you'],
    ['one person', audienceOf({ people: [marta] }), 'Marta'],
    ['one other', audienceOf({ people: [marta, luca] }), 'Marta and 1 other'],
    ['several', audienceOf({ people: [marta, luca, sara] }), 'Marta and 2 others'],
    ['a role', audienceOf({ people: [admins] }), 'Studio admins'],
    ['everyone', audienceOf({ people: [marta], everyone: true }), 'Everyone'],
    ['a public link', audienceOf({ everyone: true, link: true }), 'Anyone with the link'],
  ])('reads %s', (_case, audience, state) => {
    draw(audience);
    const button = screen.getByRole('button', { name: `Who sees Atlas: ${state}` });
    expect(button).toHaveTextContent(state);
  });

  it('gives only the public link the warning colour', () => {
    const { rerender } = draw(audienceOf({ everyone: true }));
    expect(screen.getByRole('button')).not.toHaveClass('text-status-warning');
    rerender(<AudienceButton audience={audienceOf({ link: true })} name="Atlas" />);
    expect(screen.getByRole('button')).toHaveClass('text-status-warning');
  });

  it('says no state while it is not known', () => {
    draw({ kind: 'unknown' });
    const button = screen.getByRole('button', { name: 'Who sees Atlas' });
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toHaveTextContent('');
  });
});
