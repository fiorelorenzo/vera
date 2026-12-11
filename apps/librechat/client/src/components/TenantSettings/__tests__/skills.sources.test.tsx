import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { SourcesBlock } from '../skills/SourcesBlock';
import type { SkillSource } from '../useTeamSkills';

const asked: unknown[] = [];
jest.mock('~/components/Logo/logo', () => ({
  ...jest.requireActual('~/components/Logo/logo'),
  useLogo: (logo: unknown) => {
    if (logo) asked.push(logo);
    return null;
  },
}));
jest.mock('~/components/Logo/useBrowserPalette', () => ({ useBrowserPalette: () => undefined }));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});

const source = (over: Partial<SkillSource> = {}): SkillSource => ({
  id: 'acme',
  url: 'https://github.com/acme/skills',
  ref: null,
  owner: { email: 'giulia@example.com', name: 'Giulia' },
  status: { state: 'ok', at: '2026-11-20T10:00:00.000Z', okAt: '2026-11-20T10:00:00.000Z' },
  skills: 4,
  ...over,
});

describe('the skill sources of everyone', () => {
  it('names the repository with the product’s logo, its owner, its state and how many skills it brought', () => {
    asked.length = 0;
    render(<SourcesBlock sources={[source()]} people={{}} lang="en" />);
    const row = screen.getByTestId('skill-source-acme');
    expect(within(row).getByText('acme/skills')).toBeTruthy();
    expect(within(row).getByText('Giulia')).toBeTruthy();
    expect(within(row).getByText('Up to date')).toBeTruthy();
    expect(within(row).getByText('4')).toBeTruthy();
    expect(asked.map((logo) => JSON.stringify(logo))).toContain(
      JSON.stringify({ kind: 'catalog', id: 'github' }),
    );
  });

  it('says a failed fetch in words, with the reason the service kept, and a never-read one', () => {
    render(
      <SourcesBlock
        sources={[
          source({
            id: 'bad',
            status: {
              state: 'failed',
              at: '2026-11-20T10:00:00.000Z',
              error: 'repository not found',
            },
          }),
          source({ id: 'new', status: null }),
        ]}
        people={{}}
        lang="en"
      />,
    );
    expect(within(screen.getByTestId('skill-source-bad')).getByText('Failed')).toBeTruthy();
    expect(
      within(screen.getByTestId('skill-source-bad')).getByText('repository not found'),
    ).toBeTruthy();
    expect(within(screen.getByTestId('skill-source-new')).getByText('Not read yet')).toBeTruthy();
  });

  it('says no owner for a person the head no longer has', () => {
    render(<SourcesBlock sources={[source({ owner: null })]} people={{}} lang="en" />);
    expect(screen.getByText('No owner')).toBeTruthy();
  });
});
