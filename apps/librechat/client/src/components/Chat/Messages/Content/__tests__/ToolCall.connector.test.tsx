import React from 'react';
import { RecoilRoot } from 'recoil';
import { Constants } from 'librechat-data-provider';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ToolCall } from '@librechat/chat/components';
import '~/Providers/MessagePartsHostContext';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) => {
    const translations: Record<string, string> = {
      com_assistants_completed_function: `Ran ${values?.[0]}`,
      com_assistants_running_var: `Running ${values?.[0]}`,
      com_ui_tool_calling: `Calling ${values?.[0]}`,
      com_ui_via_server: `in ${values?.[0]}`,
    };
    return translations[key] ?? key;
  },
  useProgress: (initialProgress: number) => (initialProgress >= 1 ? 1 : initialProgress),
  useExpandCollapse: () => ({ style: {}, ref: { current: null } }),
  useLazyCollapseBody: jest.requireActual('@librechat/chat/react').useLazyCollapseBody,
}));

const mockConnectors = new Map();
jest.mock('~/hooks/MCP', () => ({
  useMCPConnectors: () => mockConnectors,
  resolveConnector: jest.requireActual('~/hooks/MCP/useMCPConnectors').resolveConnector,
  useMCPServerNames: () => ['linear-seaview'],
}));

jest.mock('../ProgressText', () => ({
  __esModule: true,
  default: ({
    inProgressText,
    finishedText,
    subtitle,
    icon,
    phase,
  }: {
    inProgressText: string;
    finishedText: string;
    subtitle?: string;
    icon?: React.ReactNode;
    phase: string;
  }) => (
    <div data-testid="step">
      {icon}
      <span data-testid="label">{phase === 'running' ? inProgressText : finishedText}</span>
      {subtitle && <span data-testid="subtitle">{subtitle}</span>}
    </div>
  ),
}));

jest.mock('../Parts', () => ({ AttachmentGroup: () => null }));
jest.mock('../ToolCallInfo', () => ({ __esModule: true, default: () => null }));

const d = Constants.mcp_delimiter;
const name = `list_issues${d}linear-seaview`;
const LOGO = 'data:image/svg+xml;base64,PHN2Zy8+';

const renderStep = (props: Partial<React.ComponentProps<typeof ToolCall>> = {}) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecoilRoot>
        <ToolCall
          name={name}
          args=""
          output="[]"
          initialProgress={1}
          isSubmitting={false}
          {...props}
        />
      </RecoilRoot>
    </QueryClientProvider>,
  );

const texts = (container: HTMLElement) => container.textContent ?? '';

describe('a tool step names its connector', () => {
  beforeEach(() => {
    mockConnectors.clear();
    mockConnectors.set('linear-seaview', {
      name: 'linear-seaview',
      title: 'Linear',
      logo: { kind: 'image', src: LOGO },
    });
  });

  it('without an intent: the connector title in the label, the tool in plain words beside it, the product logo', () => {
    const { container } = renderStep();
    expect(screen.getByTestId('label')).toHaveTextContent('Ran Linear');
    expect(screen.getByTestId('subtitle')).toHaveTextContent('List issues');
    expect(container.querySelector('img')).toHaveAttribute('src', LOGO);
    expect(texts(container)).not.toContain('list_issues');
    expect(texts(container)).not.toContain(d);
  });

  it('while it runs it reads as the connector at work, not the mounted name', () => {
    const { container } = renderStep({
      args: '{}',
      output: null,
      initialProgress: 0.5,
      isSubmitting: true,
    });
    expect(screen.getByTestId('label')).toHaveTextContent('Running Linear');
    expect(texts(container)).not.toContain('linear-seaview');
  });

  it('with an intent: the intent is the label and the connector title says where', () => {
    renderStep({ args: '{"intent":"Check the open bugs","team":"web"}' });
    expect(screen.getByTestId('label')).toHaveTextContent('Check the open bugs');
    expect(screen.getByTestId('subtitle')).toHaveTextContent('in Linear');
  });

  it('a connector the person cannot list still reads as words on the letter mark, never the machine name', () => {
    mockConnectors.clear();
    const { container } = renderStep();
    expect(screen.getByTestId('label')).toHaveTextContent('Ran Linear Seaview');
    expect(container.querySelector('[data-logo="letter"]')).toHaveAttribute('data-letter', 'LS');
    expect(texts(container)).not.toContain('linear-seaview');
  });
});
