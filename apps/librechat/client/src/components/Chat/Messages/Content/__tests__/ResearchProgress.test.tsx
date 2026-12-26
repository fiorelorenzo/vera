import { render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import ResearchProgress from '../Parts/ResearchProgress';
import { toolProgressByToolCallId } from '~/hooks/SSE/toolProgress';
import { ptcTraceKey } from '~/hooks/SSE/ptc';

jest.mock('~/Providers', () => ({ useMessageContext: () => ({ messageId: 'm1' }) }));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${Object.values(values).join(' ')}` : key,
}));

const show = (message: string) => {
  const store = createStore();
  store.set(toolProgressByToolCallId(ptcTraceKey('m1', 'call_1')), message);
  return render(
    <Provider store={store}>
      <ResearchProgress toolCallId="call_1" />
    </Provider>,
  );
};

it('says who reads what, and what a finished reader found', () => {
  show(
    JSON.stringify({
      phase: 'reading',
      readers: [
        {
          n: 1,
          topic: 'Refunds',
          repository: 'acme/app',
          state: 'reading',
          points: 0,
          step: { tool: 'repo_search', args: { query: 'refund' } },
        },
        { n: 2, topic: 'Buttons', state: 'done', points: 3 },
      ],
    }),
  );
  const [first, second] = screen.getAllByRole('listitem');
  expect(first).toHaveTextContent('com_ui_research_reader 1 Refunds · acme/app');
  expect(first).toHaveTextContent('com_ui_repo_search refund');
  expect(second).toHaveTextContent('com_ui_research_done 3');
});

it('draws nothing before the first message', () => {
  const { container } = show('');
  expect(container).toBeEmptyDOMElement();
});
