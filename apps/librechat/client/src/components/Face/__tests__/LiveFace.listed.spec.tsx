import '@testing-library/jest-dom';
import { render } from '@testing-library/react';
import { RecoilRoot } from 'recoil';
import { QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { LiveFace } from '../LiveFace';

jest.mock('../useFace', () => ({ useFaceLine: () => '' }));
jest.mock('../useFaceExpression', () => ({ useFaceExpression: () => 'idle' }));

const shade = { fg: 'black', bg: 'white', ring: 'black' };
const palette = { ...shade, dark: shade };

const expressionOfRow = (conversationId: string) => {
  const client = new QueryClient();
  client.setQueryData([QueryKeys.activeJobs], {
    activeJobIds: ['paused', 'busy'],
    waitingJobIds: ['paused'],
  });
  const { container, unmount } = render(
    <QueryClientProvider client={client}>
      <RecoilRoot>
        <LiveFace palette={palette} conversationId={conversationId} working />
      </RecoilRoot>
    </QueryClientProvider>,
  );
  const expression = container.querySelector('[data-expression]')?.getAttribute('data-expression');
  unmount();
  return expression;
};

describe('the face of a running chat that is not open', () => {
  it('waits on a chat paused for the person and works on the others', () => {
    expect(expressionOfRow('paused')).toBe('waiting');
    expect(expressionOfRow('busy')).toBe('working');
  });
});
