import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { render, screen } from '@testing-library/react';
import type { TSkill } from 'librechat-data-provider';
import { makeSkill } from 'test/itemFactories';
import ShareSkill from '../ShareSkill';

let mockCanShare = true;
let mockHasShareRight = true;

jest.mock('librechat-data-provider', () => ({
  Permissions: { SHARE: 'share' },
  PermissionTypes: { SKILLS: 'skills' },
  ResourceType: { SKILL: 'skill' },
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => mockHasShareRight,
  useSkillPermissions: () => ({ isLoading: false, canShare: mockCanShare }),
}));
jest.mock('@librechat/client', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
  TooltipAnchor: ({ render: element }: { render: React.ReactNode }) => <>{element}</>,
}));
jest.mock('~/components/Sharing', () => ({
  GenericGrantAccessDialog: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const skill = (source: TSkill['source']): TSkill => ({
  ...makeSkill({ _id: 's-1', name: 'a-skill', source }),
  body: '',
  frontmatter: {},
});

describe('Share on a skill (LOR-1070)', () => {
  beforeEach(() => {
    mockCanShare = true;
    mockHasShareRight = true;
  });

  it('is offered for a skill the head’s database holds, where the person may share it', () => {
    render(<ShareSkill skill={skill('inline')} />);

    expect(screen.getByRole('button', { name: 'com_ui_share' })).toBeInTheDocument();
  });

  it('is never offered for a skill of a library (the person’s, the team’s, the product’s): its audience is who gets it', () => {
    render(<ShareSkill skill={skill('deployment')} />);

    expect(screen.queryByRole('button', { name: 'com_ui_share' })).toBeNull();
  });

  it('is not offered to a person without the right to share, whatever the skill', () => {
    mockCanShare = false;
    const { unmount } = render(<ShareSkill skill={skill('inline')} />);
    expect(screen.queryByRole('button', { name: 'com_ui_share' })).toBeNull();
    unmount();

    mockCanShare = true;
    mockHasShareRight = false;
    render(<ShareSkill skill={skill('inline')} />);
    expect(screen.queryByRole('button', { name: 'com_ui_share' })).toBeNull();
  });
});
