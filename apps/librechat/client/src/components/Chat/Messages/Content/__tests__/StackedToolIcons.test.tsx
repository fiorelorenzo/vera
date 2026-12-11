import { Constants } from 'librechat-data-provider';
import { render as rtlRender, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import StackedToolIcons from '../ToolOutput/StackedToolIcons';

const WEATHER_LOGO = 'data:image/svg+xml;base64,PHN2Zy8+';

jest.mock('~/hooks/MCP', () => ({
  useMCPServerNames: () => ['weather'],
  useMCPConnectors: () =>
    new Map([
      [
        'weather',
        {
          name: 'weather',
          title: 'Weather',
          logo: { kind: 'image', src: 'data:image/svg+xml;base64,PHN2Zy8+' },
        },
      ],
    ]),
  resolveConnector: jest.requireActual('~/hooks/MCP/useMCPConnectors').resolveConnector,
}));

/** A logo asks the query cache for its picture, so every render sits in a client. */
const render = (ui: ReactElement) =>
  rtlRender(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

describe('shared header glyphs', () => {
  it('keeps MCP identity alongside a subagent and owned search sites', () => {
    const { container } = render(
      <StackedToolIcons
        toolNames={[
          `forecast${Constants.mcp_delimiter}weather`,
          `conditions${Constants.mcp_delimiter}weather`,
          String(Constants.SUBAGENT),
          'web_search',
        ]}
        sourceDomains={['source.example']}
        maxIcons={4}
      />,
    );
    const images = Array.from(container.querySelectorAll('img'));
    expect(images).toHaveLength(2);
    expect(images[0]).toHaveAttribute('src', WEATHER_LOGO);
    expect(new URL(images[1].getAttribute('src') ?? '').searchParams.get('domain')).toBe(
      'source.example',
    );
    expect(container.querySelector('.lucide-users')).not.toBeNull();
    expect(container.querySelector('.lucide-globe')).toBeNull();
  });

  it.each(['failed', 'cancelled'] as const)('lets %s replace identity', (status) => {
    const { container } = render(
      <StackedToolIcons
        toolNames={['web_search']}
        sourceDomains={['source.example']}
        status={status}
      />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(
      container.querySelector(status === 'failed' ? '.lucide-triangle-alert' : '.lucide-x'),
    ).not.toBeNull();
  });

  it.each([
    ['create_file', 'lucide-file-plus-2'],
    ['edit_file', 'lucide-file-pen-line'],
  ])('renders %s with the same glyph as its file row', (name, glyph) => {
    const { container } = render(<StackedToolIcons toolNames={[name]} />);
    expect(container.querySelector(`.${glyph}`)).not.toBeNull();
    expect(container.querySelector('.lucide-wrench')).toBeNull();
  });

  it('retains a bounded stack and overflow count', () => {
    const { container } = render(
      <StackedToolIcons
        toolNames={['web_search', 'read_file']}
        sourceDomains={['one.example', 'two.example']}
        maxIcons={2}
      />,
    );
    expect(container.querySelectorAll('img')).toHaveLength(2);
    expect(screen.getByText('+1')).toBeInTheDocument();
  });
});
