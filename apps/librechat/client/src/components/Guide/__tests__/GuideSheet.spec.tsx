import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { Provider } from 'jotai';
import GuideSheetHost from '../GuideSheetHost';
import GuideHelp from '../GuideHelp';

const PAGES = [
  {
    id: 'use/memory',
    door: 'use',
    title: 'Memory',
    body: '# Memory\n\nSee [your data](your-data.md) and [the reference](../develop/x.md).\n',
  },
  { id: 'use/your-data', door: 'use', title: 'Your data', body: '# Your data\n\nExport it.\n' },
];

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { appTitle: 'Vera' } }),
}));
jest.mock('../api', () => ({
  pictureUrl: (src: string) => src,
  useGuide: () => ({ data: { pages: PAGES }, isError: false, refetch: jest.fn() }),
}));
jest.mock('~/lib/assets/lazy', () => ({
  lazyWithRecovery: () => jest.requireActual('../GuideSheet').default,
}));

function setup() {
  render(
    <Provider>
      <MemoryRouter>
        <input aria-label="draft" />
        <GuideHelp place="memory" />
        <GuideSheetHost />
      </MemoryRouter>
    </Provider>,
  );
  return userEvent.setup();
}

const trigger = () => screen.getByTestId('guide-help-memory');

describe('a page of the guide over where the person is', () => {
  it('closes on Escape, keeps what was typed and gives the focus back', async () => {
    const user = setup();
    await user.type(screen.getByRole('textbox', { name: 'draft' }), 'unsent');
    await user.click(trigger());
    expect(screen.getByRole('heading', { name: 'Memory' })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('guide-sheet')).not.toBeInTheDocument());
    expect(screen.getByRole('textbox', { name: 'draft' })).toHaveValue('unsent');
    await waitFor(() => expect(trigger()).toHaveFocus());
  });

  it('closes on the back button', async () => {
    const user = setup();
    await user.click(trigger());
    window.history.back();
    await waitFor(() => expect(screen.queryByTestId('guide-sheet')).not.toBeInTheDocument());
  });

  it('opens the page a link names, and leaves a link that is no page as words', async () => {
    const user = setup();
    await user.click(trigger());
    expect(screen.queryByRole('button', { name: 'the reference' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'your data' }));
    expect(screen.getByRole('heading', { name: 'Your data' })).toBeInTheDocument();
  });
});
