import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import Skills from '../areas/Skills';
import type { AreaProps } from '../areas/types';

// The people's names, avatars and memory counts are decoration the areas read from the head: none is asked here.
jest.mock('../usePeople', () => ({
  usePeopleProfiles: () => ({}),
  useMemoryCounts: () => undefined,
}));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (
        en[
          typeof values?.count === 'number' ? `${key}_${values.count === 1 ? 'one' : 'other'}` : key
        ] ??
        en[key] ??
        key
      ).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) => String(values?.[name] ?? '')),
  };
});
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

let mockEnabled = true;
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { teamSkillsEnabled: mockEnabled } }),
}));

const limits = {
  bodyChars: 200,
  bodyLines: 10,
  descriptionMin: 20,
  descriptionMax: 80,
  referenceChars: 500,
  references: 3,
  max: 5,
};
const skill = {
  name: 'weekly-report',
  description: 'Use when the team asks for the weekly report',
  bodyChars: 1234,
  references: ['template.md'],
  createdAt: '2026-10-01T10:00:00.000Z',
  updatedAt: '2026-10-20T18:54:00.000Z',
};

type ListState = {
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  data: { skills: unknown[]; canWrite: boolean; limits: typeof limits } | undefined;
  refetch: () => void;
};
let mockList: ListState;
type CatalogState = {
  isLoading: boolean;
  isError: boolean;
  data: unknown;
  refetch: () => void;
};
const catalogRows = [
  {
    name: 'using-memory',
    description: 'Use when something worth keeping comes up',
    origin: 'product',
    group: 'shared',
    voices: true,
    voiceNames: null,
    agents: true,
  },
  {
    name: 'asking-in-chat',
    description: 'Use when a question needs the owner',
    origin: 'product',
    group: 'head',
    voices: true,
    voiceNames: ['Acme'],
    agents: false,
  },
  {
    name: 'opening-changes',
    description: 'Use when a change is ready to open',
    origin: 'product',
    group: 'worker',
    voices: false,
    voiceNames: null,
    agents: true,
  },
  {
    name: 'own-habit',
    description: 'Use when an own habit applies',
    origin: 'learned',
    group: null,
    voices: true,
    voiceNames: ['Vera'],
    agents: false,
  },
];
let mockCatalog: CatalogState;
const mockSaveMutate = jest.fn();
const mockRemoveMutate = jest.fn();
const mockUndoMutate = jest.fn();
let mockHistory: {
  isLoading: boolean;
  isError: boolean;
  data: unknown;
  error: unknown;
  refetch: () => void;
};

let mockSkillAgents = false;

jest.mock('../useTeamSkills', () => ({
  useTeamSkills: (enabled: boolean) => (enabled ? mockList : { ...mockList, data: undefined }),
  useSkillsCatalog: () => mockCatalog,
  useTeamSkill: (name: string | null) => ({
    data:
      name === null
        ? undefined
        : {
            name,
            description: skill.description,
            body: '# Steps\n1. Gather',
            references: [],
            agents: mockSkillAgents,
          },
    isError: false,
    error: null,
  }),
  useTeamSkillHistory: () => mockHistory,
  useSaveTeamSkill: () => ({ mutate: mockSaveMutate, isLoading: false }),
  useRemoveTeamSkill: () => ({ mutate: mockRemoveMutate, isLoading: false, isError: false }),
  useUndoTeamSkill: () => ({
    mutate: mockUndoMutate,
    isLoading: false,
    isError: false,
    error: null,
    reset: jest.fn(),
  }),
}));

const props = {} as AreaProps;
const answer = (canWrite: boolean, skills: unknown[] = [skill]): ListState => ({
  isLoading: false,
  isError: false,
  error: null,
  data: { skills, canWrite, limits },
  refetch: jest.fn(),
});

beforeEach(() => {
  mockEnabled = true;
  mockCatalog = {
    isLoading: false,
    isError: false,
    data: { skills: catalogRows, personal: { skills: 7, people: 3 } },
    refetch: jest.fn(),
  };
  mockList = answer(true);
  mockHistory = {
    isLoading: false,
    isError: false,
    error: null,
    data: { entries: [] },
    refetch: jest.fn(),
  };
  mockSkillAgents = false;
  mockSaveMutate.mockReset();
  mockRemoveMutate.mockReset();
  mockUndoMutate.mockReset();
});

const fill = (label: RegExp | string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

function openWriter() {
  render(<Skills {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'Write a skill' }));
  fill('Name', 'night-shift');
  fill('When to use it', 'Use when someone hands the shift over at night');
  fill('Steps', '# Handover\n1. List what is open');
}

describe('the Skills area', () => {
  it('lists the skills for a member who cannot write, without any control to change them', () => {
    mockList = answer(false);
    render(<Skills {...props} />);
    expect(screen.getByText('weekly-report')).toBeInTheDocument();
    expect(screen.getByText(skill.description)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Write a skill' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Edit/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
    expect(screen.getByText(/Only someone who manages the settings/)).toBeInTheDocument();
  });

  it('gives a writer the controls, and names the skill on each', () => {
    render(<Skills {...props} />);
    expect(screen.getByRole('button', { name: 'Write a skill' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Edit weekly-report' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove weekly-report' })).toBeInTheDocument();
  });

  it('says in a sentence that the person has no access when the service answers 403', () => {
    mockList = {
      ...answer(false),
      data: undefined,
      isError: true,
      error: { response: { status: 403, data: { message: 'forbidden' } } },
    };
    render(<Skills {...props} />);
    expect(screen.getByText("You do not have access to the team's skills.")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Write a skill' })).toBeNull();
  });

  it('offers a retry when the service fails for another reason', () => {
    mockList = {
      ...answer(false),
      data: undefined,
      isError: true,
      error: { response: { status: 502, data: {} } },
    };
    render(<Skills {...props} />);
    expect(screen.getByText("The team's skills are not available right now.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mockList.refetch).toHaveBeenCalled();
  });

  it('says it is off, and asks the service for nothing, where no skills service is configured', () => {
    mockEnabled = false;
    render(<Skills {...props} />);
    expect(
      screen.getByText('Team skills are not available on this installation.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('weekly-report')).toBeNull();
  });

  it('says what an empty team has and how to start', () => {
    mockList = answer(true, []);
    render(<Skills {...props} />);
    expect(screen.getByText('No team skills yet')).toBeInTheDocument();
  });

  it('stops offering a new skill at the service limit and says why', () => {
    mockList = answer(
      true,
      Array.from({ length: 5 }, (_v, n) => ({ ...skill, name: `skill-${n}` })),
    );
    render(<Skills {...props} />);
    expect(screen.getByRole('button', { name: 'Write a skill' })).toBeDisabled();
    expect(screen.getByText(/reached its 5 skills/)).toBeInTheDocument();
  });
});

describe('every skill, by origin (LOR-727)', () => {
  const section = (name: string) => screen.getByRole('region', { name });

  it('groups the rows by where they come from, each with who uses it', () => {
    render(<Skills {...props} />);
    expect(within(section('Product')).getByText('using-memory')).toBeInTheDocument();
    expect(within(section('Product')).getByText('opening-changes')).toBeInTheDocument();
    expect(within(section('Team')).getByText('weekly-report')).toBeInTheDocument();
    expect(within(section('Learned')).getByText('own-habit')).toBeInTheDocument();
    expect(within(section('Product')).getByText('Voices and agents')).toBeInTheDocument();
    expect(within(section('Product')).getByText('Agents')).toBeInTheDocument();
    expect(within(section('Product')).getByText('Voices: Acme')).toBeInTheDocument();
    expect(within(section('Team')).getByText('Voices')).toBeInTheDocument();
  });

  it('keeps the search field 44px tall on a phone: it is full width there and only grows in a row', () => {
    render(<Skills {...props} />);
    const search = screen.getByRole('searchbox', { name: 'Search skills by name' });
    // Above the phone the field and the filter share a row; on it they are a column, where `flex-1` (basis 0) collapsed the field.
    expect(search).toHaveClass('h-11', 'w-full', 'sm:flex-1');
    expect(search).not.toHaveClass('flex-1');
  });

  it('answers "does the coding agent use this skill" by filtering on the agents', () => {
    render(<Skills {...props} />);
    fireEvent.click(screen.getByLabelText('Agents'));
    expect(screen.getByText('using-memory')).toBeInTheDocument();
    expect(screen.getByText('opening-changes')).toBeInTheDocument();
    expect(screen.queryByText('asking-in-chat')).toBeNull();
    expect(screen.queryByText('weekly-report')).toBeNull();
    expect(screen.queryByText('own-habit')).toBeNull();
  });

  it('shows the personal skills as one line of numbers and never names one', () => {
    render(<Skills {...props} />);
    expect(
      within(section('Personal')).getByText(/Personal skills: 7, written by 3 people/),
    ).toBeInTheDocument();
    expect(within(section('Personal')).queryByRole('listitem')).toBeNull();
  });

  it('keeps Edit and Remove for the team only, and gives a product or learned row neither', () => {
    render(<Skills {...props} />);
    expect(screen.getAllByRole('button', { name: /^Edit / })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(1);
    expect(screen.getAllByText('Ships with the product.').length).toBeGreaterThan(0);
  });

  it('keeps the team list when the other skills cannot be read, and says so', () => {
    mockCatalog = { ...mockCatalog, isError: true, data: undefined };
    render(<Skills {...props} />);
    expect(screen.getByText('weekly-report')).toBeInTheDocument();
    expect(screen.getAllByText('The other skills are not available right now.').length).toBe(2);
  });
});

describe('the skill editor', () => {
  it('sends the typed description, body and why, with the name, and only when the form is valid', () => {
    render(<Skills {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Write a skill' }));
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    fill('Name', 'night-shift');
    fill('When to use it', 'Use when someone hands the shift over at night');
    fill('Steps', '# Handover\n1. List what is open');
    fill(/^Why/, 'the night team asked');
    expect(save).toBeEnabled();
    fireEvent.click(save);
    expect(mockSaveMutate).toHaveBeenCalledWith(
      {
        name: 'night-shift',
        description: 'Use when someone hands the shift over at night',
        body: '# Handover\n1. List what is open',
        agents: false,
        why: 'the night team asked',
      },
      expect.anything(),
    );
  });

  it('offers "Also for coding agents", off for a new skill, and sends what was chosen (LOR-923)', () => {
    openWriter();
    const box = screen.getByRole('checkbox', { name: 'Also for coding agents' });
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    expect(box).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockSaveMutate.mock.calls[0][0]).toMatchObject({ agents: true });
  });

  it('shows the flag a skill has now when it is edited, and can turn it off', () => {
    mockSkillAgents = true;
    render(<Skills {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit weekly-report' }));
    const box = screen.getByRole('checkbox', { name: 'Also for coding agents' });
    expect(box).toBeChecked();
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockSaveMutate.mock.calls[0][0]).toMatchObject({ name: 'weekly-report', agents: false });
  });

  it('leaves why out when it is blank', () => {
    openWriter();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockSaveMutate.mock.calls[0][0]).not.toHaveProperty('why');
  });

  it('keeps every typed word and lists the service problems when the lint refuses', () => {
    mockSaveMutate.mockImplementation((_draft, options: { onError: (e: unknown) => void }) =>
      options.onError({
        response: {
          status: 400,
          data: {
            ok: false,
            code: 'refused',
            message: 'the skill was refused',
            problems: [
              { message: 'The description must start with "Use when".' },
              { message: 'The body mentions a secret.' },
            ],
          },
        },
      }),
    );
    openWriter();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const alert = screen.getByRole('alert');
    expect(
      within(alert).getByText('The description must start with "Use when".'),
    ).toBeInTheDocument();
    expect(within(alert).getByText('The body mentions a secret.')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('night-shift');
    expect(screen.getByLabelText('When to use it')).toHaveValue(
      'Use when someone hands the shift over at night',
    );
    expect(screen.getByLabelText('Steps')).toHaveValue('# Handover\n1. List what is open');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('shows the live counters and refuses to send a body over the limit', () => {
    openWriter();
    expect(screen.getByText(/31 of 200 characters, 2 of 10 lines/)).toBeInTheDocument();
    fill('Steps', 'x'.repeat(201));
    expect(screen.getByText(/201 of 200 characters.*That is over the limit/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('locks the name while editing and loads the skill text from the service', () => {
    render(<Skills {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit weekly-report' }));
    expect(screen.getByLabelText('Name')).toBeDisabled();
    expect(screen.getByLabelText('Name')).toHaveValue('weekly-report');
    expect(screen.getByLabelText('Steps')).toHaveValue('# Steps\n1. Gather');
  });

  it('asks before removing, and says it reaches every voice', () => {
    render(<Skills {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove weekly-report' }));
    expect(screen.getByText(/Every voice loses it within seconds/)).toBeInTheDocument();
    expect(mockRemoveMutate).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(mockRemoveMutate).toHaveBeenCalledWith('weekly-report', expect.anything());
  });
});

describe('the history fold', () => {
  const entries = [
    {
      commit: 'c0ffee1',
      at: '2026-10-20T18:54:00.000Z',
      subject: 'Update weekly-report',
      actor: 'team:alice@example.com',
      why: 'new quarter',
      name: 'weekly-report',
    },
    {
      commit: 'c0ffee2',
      at: '2026-10-19T08:00:00.000Z',
      subject: 'Create weekly-report',
      actor: null,
      why: null,
      name: 'weekly-report',
    },
  ];

  it('lists who changed what without the team: prefix, and undoes the chosen commit after a yes', () => {
    mockHistory = { ...mockHistory, data: { entries } };
    render(<Skills {...props} />);
    expect(screen.queryByText('Update weekly-report')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^History/ }));
    expect(screen.getByText(/alice@example.com/)).toBeInTheDocument();
    expect(screen.queryByText(/team:alice/)).toBeNull();
    expect(screen.getByText('Why: new quarter')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Undo: Update weekly-report' }));
    expect(mockUndoMutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    expect(mockUndoMutate).toHaveBeenCalledWith('c0ffee1', expect.anything());
  });

  it('shows no Undo to a person who cannot write', () => {
    mockList = answer(false);
    mockHistory = { ...mockHistory, data: { entries } };
    render(<Skills {...props} />);
    fireEvent.click(screen.getByRole('button', { name: /^History/ }));
    expect(screen.getByText('Update weekly-report')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Undo/ })).toBeNull();
  });
});
