import React from 'react';
import { RecoilRoot } from 'recoil';
import { act, fireEvent, render, screen } from '@testing-library/react';
import MemoryMapView from '../MemoryMapView';
import { decodeLayout } from '../payload';
import { download } from '../testLayout';
import store from '~/store';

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
jest.mock('@librechat/client', () => {
  const { forwardRef } = jest.requireActual<typeof React>('react');
  return {
    Button: forwardRef<HTMLButtonElement, React.ButtonHTMLAttributes<HTMLButtonElement>>(
      ({ children, ...props }, ref) => (
        <button ref={ref} type="button" {...props}>
          {children}
        </button>
      ),
    ),
    useMediaQuery: () => false,
  };
});
jest.mock('~/components/PageShell/DetailPanel', () => ({
  DETAIL_DOCKED_QUERY: '',
  DetailPanel: () => null,
  escapeBelongsToPopup: () => false,
}));
jest.mock('~/components/Loading', () => ({ Loading: () => <div data-testid="loading" /> }));
jest.mock('../../MemoryBrowser/MemoryCards', () => ({ TypeChip: () => null }));
jest.mock('../MemoryDetailBody', () => ({
  __esModule: true,
  default: ({ id }: { id: string }) => <div data-testid="detail">{id}</div>,
}));

const mockLayout = jest.fn();
const mockPoint = jest.fn();
jest.mock('../useMemoryMap', () => ({
  MAP_ROOT: '/api/memory-browser/map',
  useMapLayout: () => mockLayout(),
  useMapPoint: (_version: string, index: number | null) => mockPoint(index),
  useMapSnippets: () => ({ data: undefined }),
}));

const mockCanvas = {
  fit: jest.fn(),
  zoom: jest.fn(),
  flyToCircle: jest.fn(),
  flyToPoint: jest.fn(),
  focus: jest.fn(),
  centre: jest.fn(),
};
let mockCanvasProps: Record<string, any>;
jest.mock('../MapCanvas', () => ({
  __esModule: true,
  default: jest
    .requireActual<typeof React>('react')
    .forwardRef((props: Record<string, any>, ref: React.Ref<unknown>) => {
      jest.requireActual<typeof React>('react').useImperativeHandle(ref, () => mockCanvas);
      mockCanvasProps = props;
      return <div data-testid="canvas" />;
    }),
}));

const layout = decodeLayout(download());
const memory = (index: number, id: string) => ({
  index,
  id,
  text: `about ${id}`,
  type: null,
  at: null,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockLayout.mockReturnValue({
    data: { layout, version: 'v1' },
    isError: false,
    refetch: jest.fn(),
  });
  const points: Record<number, unknown> = {
    0: { memory: memory(0, 'm-0'), neighbours: [memory(1, 'm-1')] },
    1: { memory: memory(1, 'm-1'), neighbours: [] },
  };
  mockPoint.mockImplementation((index: number | null) => ({ data: points[index ?? -1] }));
});

const view = (over: Partial<React.ComponentProps<typeof MemoryMapView>> = {}) => (
  <RecoilRoot initializeState={({ set }) => set(store.lang, 'en-US')}>
    <MemoryMapView
      type={null}
      removedIds={new Set()}
      fly={null}
      search={<span />}
      windowFrom={undefined}
      onAsk={jest.fn()}
      onShowList={jest.fn()}
      onFlown={jest.fn()}
      {...over}
    />
  </RecoilRoot>
);

it('says how much the map holds, and hands the canvas what a filter dims', () => {
  const { rerender } = render(view());
  expect(screen.getByTestId('memory-map-summary')).toHaveTextContent(
    '4 memories, 1 theme, 2 projects',
  );
  rerender(view({ type: 'experience' }));
  expect([...mockCanvasProps.states]).toEqual([1, 0, 1, 1]);
});

it('opens a point with its closest memories, and walks from one to the next without leaving the map', () => {
  render(view());
  act(() => mockCanvasProps.onSelect(0));
  expect(screen.getByTestId('detail')).toHaveTextContent('m-0');
  expect(mockCanvasProps.neighbours).toEqual([1]);

  fireEvent.click(screen.getByRole('button', { name: 'about m-1' }));
  expect(screen.getByTestId('detail')).toHaveTextContent('m-1');
  expect(mockCanvas.flyToPoint).toHaveBeenCalledWith(1);
  expect(mockCanvasProps.selected).toBe(1);
});

it('flies to a theme the search found', () => {
  render(
    view({ fly: { kind: 'theme', theme: { id: 'th-aaaaaaaaaa', name: 'Garden' }, nonce: 1 } }),
  );
  expect(mockCanvas.flyToCircle).toHaveBeenCalledWith(20000, 20000, 6000);
  expect(mockCanvasProps.focusTheme).toBe(0);
});

it('offers the list where the browser cannot draw, and says so when there is no map yet', () => {
  const onShowList = jest.fn();
  const { unmount } = render(view({ onShowList }));
  act(() => mockCanvasProps.onUnsupported());
  fireEvent.click(screen.getAllByRole('button', { name: 'Show as list' }).at(-1) as HTMLElement);
  expect(onShowList).toHaveBeenCalled();
  unmount();

  mockLayout.mockReturnValue({
    isError: true,
    error: { response: { status: 404 } },
    refetch: jest.fn(),
  });
  render(view());
  expect(screen.getByText('The map is not ready yet')).toBeInTheDocument();
});

it('takes a search result once: a refreshed map does not fly there again, and a failed refresh keeps the map', () => {
  const onFlown = jest.fn();
  const fly = { kind: 'theme' as const, theme: { id: 'th-aaaaaaaaaa', name: 'Garden' }, nonce: 7 };
  const { rerender } = render(view({ fly, onFlown }));
  mockLayout.mockReturnValue({
    data: { layout: decodeLayout(download()), version: 'v2' },
    isError: true,
    error: { response: { status: 502 } },
    refetch: jest.fn(),
  });
  rerender(view({ fly, onFlown }));
  expect(mockCanvas.flyToCircle).toHaveBeenCalledTimes(1);
  expect(onFlown).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('canvas')).toBeInTheDocument();
});

it('gives the keyboard back to the map when the sheet closes, on Escape too', () => {
  render(view());
  act(() => mockCanvasProps.onSelect(0));
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByTestId('detail')).toBeNull();
  expect(mockCanvas.focus).toHaveBeenCalled();
});

it('on a narrow screen brings the tapped point to the middle and keeps the map above the sheet', () => {
  render(view());
  expect(screen.getByTestId('memory-map-frame')).not.toHaveClass('fixed');
  act(() => mockCanvasProps.onSelect(0));
  expect(mockCanvas.centre).toHaveBeenCalledWith(0);
  expect(screen.getByTestId('memory-map-frame')).toHaveClass('fixed', 'top-0');
});
