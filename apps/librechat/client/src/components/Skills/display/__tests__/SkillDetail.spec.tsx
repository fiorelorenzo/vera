/* eslint-disable i18next/no-literal-string -- stand-ins for the parts this spec does not look at */
import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TSkill } from 'librechat-data-provider';
import { makeSkill } from 'test/itemFactories';
import SkillDetail from '../SkillDetail';

let mockActive = true;
let mockOrigin: { key: string } = { key: 'authored' };
let mockPermissions = { canEdit: true, canDelete: true, canShare: true };
let mockPaused = false;
const mockToggle = jest.fn();
let mockUsage: Map<string, number> | undefined;

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) =>
    values?.count !== undefined ? `${key}:${values.count}` : key,
  useAuthContext: () => ({ user: { id: 'u1' } }),
  useSkillPermissions: () => mockPermissions,
  useSkillActiveState: () => ({ isActive: () => !mockPaused, toggle: mockToggle }),
}));
jest.mock('~/data-provider', () => ({ useListSkillFilesQuery: () => ({ data: { files: [] } }) }));
jest.mock('@librechat/client', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
}));
jest.mock('~/components/TenantSettings/RowMenu', () => ({
  RowMenu: ({ items, testId }: any) => (
    <div data-testid={testId}>
      {items.map((item: any) => (
        <button
          key={item.id}
          type="button"
          data-destructive={item.destructive}
          onClick={item.onSelect}
        >
          {item.label}
        </button>
      ))}
    </div>
  ),
}));
jest.mock('../../buttons', () => ({
  ShareSkill: () => <button type="button">share</button>,
}));
jest.mock('../../dialogs/DeleteSkill', () => ({
  __esModule: true,
  default: ({ skillName, onClose }: { skillName: string; onClose: () => void }) => (
    <div role="dialog">
      confirm {skillName}
      <button type="button" onClick={onClose}>
        keep
      </button>
    </div>
  ),
}));
jest.mock('../SkillMarkdownRenderer', () => ({ __esModule: true, default: () => <p>body</p> }));
jest.mock('../ViewToggle', () => ({ __esModule: true, default: () => null }));
jest.mock('../../library/SkillReach', () => ({
  useSkillFacts: () => ({ active: mockActive, origin: mockOrigin }),
  SkillLine: () => <p>line</p>,
  SkillBoxes: ({
    paused,
    onPausedChange,
  }: {
    paused: boolean;
    onPausedChange: (p: boolean) => void;
  }) => (
    <section>
      boxes {paused ? 'paused' : 'on'}
      <button type="button" onClick={() => onPausedChange(!paused)}>
        pause
      </button>
    </section>
  ),
  SkillNotice: () => null,
}));
jest.mock('../../library/Availability', () => ({
  AvailabilitySection: ({
    paused,
    onChange,
  }: {
    paused: boolean;
    onChange: (p: boolean) => void;
  }) => (
    <section>
      availability {paused ? 'paused' : 'on'}
      <button type="button" onClick={() => onChange(!paused)}>
        pause
      </button>
    </section>
  ),
}));
jest.mock('../../library/api', () => ({
  USAGE_DAYS: 30,
  useSkillUsage: () => ({ data: mockUsage, isSuccess: mockUsage !== undefined }),
}));

const skill: TSkill = {
  ...makeSkill({ _id: 'l-1', name: 'a-skill', source: 'deployment' }),
  body: 'Use when a thing.',
  frontmatter: {},
};

const renderDetail = () =>
  render(<SkillDetail skill={skill} onEdit={jest.fn()} onDelete={jest.fn()} />);

describe('a skill’s header in the side panel (LOR-1070, LOR-1079)', () => {
  beforeEach(() => {
    mockActive = true;
    mockOrigin = { key: 'authored' };
    mockPermissions = { canEdit: true, canDelete: true, canShare: true };
    mockPaused = false;
    mockUsage = new Map([['a-skill', 4]]);
    mockToggle.mockReset();
  });

  it('a personal skill has Edit as its one action and Delete in red in the menu, with no Share', () => {
    renderDetail();

    expect(screen.getByRole('button', { name: /com_ui_edit/ })).toBeInTheDocument();
    const remove = screen.getByRole('button', { name: 'com_skills_delete' });
    expect(remove).toHaveAttribute('data-destructive', 'true');
    expect(screen.getByTestId('skill-detail-menu')).toContainElement(remove);
    expect(screen.queryByRole('button', { name: 'com_ui_delete' })).toBeNull();
  });

  it('asks before it deletes: the menu only opens the confirmation, and keeping closes it', () => {
    renderDetail();
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'com_skills_delete' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('confirm a-skill');

    fireEvent.click(screen.getByRole('button', { name: 'keep' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a team skill, which the person does not own, has no Edit and no Delete', () => {
    mockOrigin = { key: 'team' };
    mockPermissions = { canEdit: false, canDelete: false, canShare: false };
    renderDetail();

    expect(screen.queryByRole('button', { name: /com_ui_edit/ })).toBeNull();
    expect(screen.queryByTestId('skill-detail-menu')).toBeNull();
  });

  it('a product skill reads the same: nothing to edit, nothing to delete', () => {
    mockOrigin = { key: 'product' };
    mockPermissions = { canEdit: false, canDelete: false, canShare: false };
    renderDetail();

    expect(screen.queryByRole('button', { name: /com_ui_edit/ })).toBeNull();
    expect(screen.queryByTestId('skill-detail-menu')).toBeNull();
  });

  it('an external skill’s text is its source’s: no Edit and no Delete, even for a writer', () => {
    mockOrigin = { key: 'vendored' };
    renderDetail();

    expect(screen.queryByRole('button', { name: /com_ui_edit/ })).toBeNull();
    expect(screen.queryByTestId('skill-detail-menu')).toBeNull();
  });

  it('pauses and resumes from Arrives at, the one place, and says how much the skill is used', () => {
    mockPaused = true;
    renderDetail();

    expect(screen.getByText(/boxes paused/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'pause' }));
    expect(mockToggle).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('skill-usage')).toHaveTextContent('com_skills_usage_other:4');
  });

  it('a skill the head’s database holds can still be paused, from the same words', () => {
    mockActive = false;
    renderDetail();

    expect(screen.getByText(/availability on/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'pause' }));
    expect(mockToggle).toHaveBeenCalledTimes(1);
  });

  it('shows no count rather than a made-up zero when use could not be read', () => {
    mockUsage = undefined;
    renderDetail();

    expect(screen.getByTestId('skill-usage')).toHaveTextContent('com_skills_usage_unknown');
  });

  it('counts a skill never reached for as none, once use is read', () => {
    mockUsage = new Map();
    renderDetail();

    expect(screen.getByTestId('skill-usage')).toHaveTextContent('com_skills_usage_other:0');
  });
});
