import '@testing-library/jest-dom';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { HelpRow } from '../help';
import ToolsStep from '../ToolsStep';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));
jest.mock('~/components/Logo', () => ({ Logo: () => null }));
jest.mock('~/components/Connections/door', () => {
  const actual = jest.requireActual('~/components/Connections/door');
  const { useSearchParams } = jest.requireActual('react-router-dom');
  return {
    ...actual,
    useResumeWizard: () => undefined,
    DoorWizard: function Wizard() {
      const [, setParams] = useSearchParams();
      return <button type="button" data-testid="cancel" onClick={() => setParams({})} />;
    },
  };
});

const row: HelpRow = {
  kind: 'code',
  connected: false,
  products: [
    {
      id: 'github',
      name: 'GitHub',
      logo: { kind: 'catalog', id: 'github' },
      connected: false,
      action: { type: 'wizard', door: 'supported', extra: {} },
    },
  ],
};

it('moves the focus to the connection as it opens, and back to the question as it closes', () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecoilRoot>
        <MemoryRouter>
          <ToolsStep
            rows={[row]}
            state={{ mine: [], signIns: [], may: { supported: true } } as never}
          />
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>,
  );
  expect(document.body).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: 'com_welcome_tools_connect_named' }));
  expect(screen.getByRole('region', { name: 'com_welcome_tools_title' })).toHaveFocus();
  fireEvent.click(screen.getByTestId('cancel'));
  expect(screen.getByRole('heading', { name: 'com_welcome_tools_title' })).toHaveFocus();
});
