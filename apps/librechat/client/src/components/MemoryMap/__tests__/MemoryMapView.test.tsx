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
    /** A wide window unless a test says narrow: from 1024px the memory is a popup, under it a sheet. */
    useMediaQuery: (query: string) =>
      query === 'docked' && (globalThis as { __narrow?: boolean }).__narrow !== true,
    Popover: ({ children }: React.PropsWithChildren) => <>{children}</>,
    PopoverTrigger: ({ children }: React.PropsWithChildren) => <>{children}</>,
    PopoverContent: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  };
});
jest.mock('~/components/PageShell/DetailPanel', () => ({
  DETAIL_DOCKED_QUERY: 'docked',
  escapeBelongsToPopup: () => false,
}));
jest.mock('~/components/Loading', () => ({ Loading: () => <div data-testid="loading" /> }));
jest.mock('../../MemoryBrowser/MemoryCards', () => ({ TypeChip: () => null }));
jest.mock('../MemoryDetailBody', () => ({
  __esModule: true,
  default: ({
    id,
    project,
    onClose,
    children,
  }: React.PropsWithChildren<{
    id: string;
    project: { name: string } | null;
    onClose: () => void;
  }>) => (
    <div data-testid="detail" data-project={project?.name ?? ''}>
      {id}
      <button type="button" aria-label="Close" onClick={onClose} />
      {children}
    </div>
  ),
}));

const mockLocate = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  request: { get: (url: string) => mockLocate(url) },
}));
const mockLayout = jest.fn();
const mockPoint = jest.fn();
jest.mock('../useMemoryMap', () => ({
  MAP_ROOT: '/api/memory-browser/map',
  useMapLayout: () => mockLayout(),
  useMapPoint: (_version: string, index: number | null) => mockPoint(index),
  useMapSnippets: () => ({ data: undefined }),
  useMapLinks: () => ({ data: undefined }),
}));

const mockCanvas = {
  fit: jest.fn(),
  zoom: jest.fn(),
  flyToCircle: jest.fn(),
  flyToPoint: jest.fn(),
  focus: jest.fn(),
  centre: jest.fn(),
  show: jest.fn(),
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

/** jsdom lays nothing out: the popup is 384 by 300, the size a render gives it. */
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get: () => 384,
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get: () => 300,
  });
});

beforeEach(() => {
  jest.clearAllMocks();
  (globalThis as { __narrow?: boolean }).__narrow = false;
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
      project={null}
      removedIds={new Set()}
      fly={null}
      windowFrom={undefined}
      onAsk={jest.fn()}
      onShowList={jest.fn()}
      onFlown={jest.fn()}
      {...over}
    />
  </RecoilRoot>
);

const MAP = { width: 1100, height: 700 };
const open = (byKeyboard = false) => act(() => mockCanvasProps.onSelect(0, byKeyboard));
const frameAt = (x: number, y: number, flying = false) =>
  act(() => mockCanvasProps.onFrame({ x, y }, MAP, flying));
const popup = () => screen.getByTestId('memory-map-popup');

it('hands the canvas what the kind and the project dim', () => {
  const { rerender } = render(view());
  rerender(view({ type: 'experience' }));
  expect([...mockCanvasProps.states]).toEqual([1, 0, 1, 1]);
  rerender(view({ project: 'acme' }));
  expect([...mockCanvasProps.states]).toEqual([1, 1, 1, 0]);
});

it('flies to the project chosen beside the map, and back to the whole map when it is cleared', () => {
  const { rerender } = render(view());
  expect(mockCanvas.fit).not.toHaveBeenCalled();
  rerender(view({ project: 'acme' }));
  expect(mockCanvas.flyToCircle).toHaveBeenCalledWith(50000, 40000, 6000);
  rerender(view());
  expect(mockCanvas.fit).toHaveBeenCalledTimes(1);
});

it('goes to a project that was already chosen when the map opens', () => {
  render(view({ project: 'acme' }));
  expect(mockCanvas.flyToCircle).toHaveBeenCalledWith(50000, 40000, 6000);
});

it('opens a memory in a popup beside its point, which follows it, flips near an edge and waits while it is out of sight', () => {
  render(view());
  expect(screen.queryByTestId('memory-map-popup')).toBeNull();
  open();
  expect(screen.getByRole('dialog', { name: 'Memory' })).toBeInTheDocument();
  expect(screen.getByTestId('detail')).toHaveAttribute('data-project', 'homebase');
  expect(mockCanvas.centre).not.toHaveBeenCalled();
  expect(mockCanvas.show).toHaveBeenCalledWith(0);

  frameAt(300, 350);
  expect(popup().style.transform).toBe('translate3d(318px, 294px, 0)');
  expect(screen.getByTestId('memory-map-pointer')).toHaveAttribute('data-side', 'right');
  frameAt(1000, 350);
  expect(popup().style.transform).toBe('translate3d(598px, 294px, 0)');
  expect(screen.getByTestId('memory-map-pointer')).toHaveAttribute('data-side', 'left');

  frameAt(1300, 350);
  expect(popup().style.opacity).toBe('0');
  expect(popup().style.pointerEvents).toBe('none');
  frameAt(900, 350);
  expect(popup().style.opacity).toBe('1');
});

it('leaves the tab order and the accessibility tree while its point is out of sight, and comes back with it', () => {
  render(view());
  open(true);
  frameAt(300, 350);
  expect(screen.getByRole('dialog')).toHaveFocus();

  frameAt(1300, 350);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
  /* The focus it held is not left on something no one can see. */
  expect(mockCanvas.focus).toHaveBeenCalledTimes(1);

  frameAt(300, 350);
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
});

it('keeps the focus it was given while the camera is still flying to its point', () => {
  render(view());
  open(true);
  frameAt(1300, 350, true);

  expect(popup().style.opacity).toBe('0');
  expect(screen.getByRole('dialog')).toHaveFocus();
  expect(mockCanvas.focus).not.toHaveBeenCalled();
});

it('leaves Escape to a field elsewhere on the page, such as the map search with its results closed', () => {
  render(
    <>
      <input type="search" aria-label="search" />
      {view()}
    </>,
  );
  open();
  fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' });
  expect(screen.getByRole('dialog')).toBeInTheDocument();

  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('takes the focus when it was opened with the keyboard, and leaves it where it was for a click', () => {
  render(view());
  open(false);
  expect(screen.getByRole('dialog')).not.toHaveFocus();
  act(() => mockCanvasProps.onBackground());
  open(true);
  expect(screen.getByRole('dialog')).toHaveFocus();
});

it('closes on Escape and on its corner, giving the focus back to the map, and on a click on empty map', () => {
  render(view());
  open(true);
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByTestId('memory-map-popup')).toBeNull();
  expect(mockCanvas.focus).toHaveBeenCalledTimes(1);

  open();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByTestId('memory-map-popup')).toBeNull();
  expect(mockCanvas.focus).toHaveBeenCalledTimes(2);

  open();
  act(() => mockCanvasProps.onBackground());
  expect(screen.queryByTestId('memory-map-popup')).toBeNull();
});

it('walks from a memory to its closest, the camera and the popup going with it and the focus staying in', () => {
  render(view());
  open();
  expect(mockCanvasProps.neighbours).toEqual([1]);

  fireEvent.click(screen.getByRole('button', { name: 'about m-1' }));
  expect(screen.getByTestId('detail')).toHaveTextContent('m-1');
  expect(mockCanvas.flyToPoint).toHaveBeenCalledWith(1, 414);
  expect(mockCanvasProps.selected).toBe(1);
  expect(screen.getByRole('dialog')).toHaveFocus();
});

it('opens the same popup for a memory the search found, once its place is known', async () => {
  mockLocate.mockResolvedValue({ version: 'v1', points: [{ id: 'm-1', index: 1 }] });
  render(view({ fly: { kind: 'memory', memoryId: 'm-1', nonce: 1, byKeyboard: true } }));
  await act(async () => {});

  expect(mockCanvas.flyToPoint).toHaveBeenCalledWith(1, 414);
  expect(mockCanvasProps.selected).toBe(1);
  expect(screen.getByRole('dialog')).toHaveTextContent('m-1');
  expect(screen.getByRole('dialog')).toHaveFocus();
});

it('shows a found memory the map does not hold yet in the corner, with no pointer', async () => {
  mockLocate.mockResolvedValue({ version: 'v1', points: [] });
  render(view({ fly: { kind: 'memory', memoryId: 'm-9', nonce: 1, byKeyboard: false } }));
  await act(async () => {});

  expect(popup().style.opacity).toBe('1');
  expect(screen.getByTestId('memory-map-pointer')).toHaveAttribute('data-side', 'none');
  expect(screen.getByTestId('detail')).toHaveTextContent('m-9');
});

it('flies to a theme the search found', () => {
  render(
    view({
      fly: {
        kind: 'theme',
        theme: { id: 'th-aaaaaaaaaa', name: 'Garden' },
        nonce: 1,
        byKeyboard: false,
      },
    }),
  );
  expect(mockCanvas.flyToCircle).toHaveBeenCalledWith(20000, 20000, 6000);
  expect(mockCanvasProps.focusTheme).toBe(0);
});

it('offers the list where the browser cannot draw, and says so when there is no map yet', () => {
  const onShowList = jest.fn();
  const { unmount } = render(view({ onShowList }));
  act(() => mockCanvasProps.onUnsupported());
  fireEvent.click(screen.getByRole('button', { name: 'Show as list' }));
  expect(onShowList).toHaveBeenCalled();
  unmount();

  mockLayout.mockReturnValue({
    isError: true,
    error: { response: { status: 404 } },
    refetch: jest.fn(),
  });
  render(view({ corner: <button type="button" aria-label="Show filters" /> }));
  expect(screen.getByText('The map is not ready yet')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Show filters' })).toBeInTheDocument();
});

it('takes a search result once: a refreshed map does not fly there again, and a failed refresh keeps the map', () => {
  const onFlown = jest.fn();
  const fly = {
    kind: 'theme' as const,
    theme: { id: 'th-aaaaaaaaaa', name: 'Garden' },
    nonce: 7,
    byKeyboard: false,
  };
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

it('under 1024px opens the sheet instead, brings the point to the middle and keeps the map above it', () => {
  (globalThis as { __narrow?: boolean }).__narrow = true;
  render(view());
  expect(screen.getByTestId('memory-map-frame')).not.toHaveClass('fixed');
  open();
  expect(screen.queryByTestId('memory-map-popup')).toBeNull();
  expect(screen.getByTestId('memory-map-sheet')).toBeInTheDocument();
  expect(mockCanvas.centre).toHaveBeenCalledWith(0);
  expect(screen.getByTestId('memory-map-frame')).toHaveClass('fixed', 'top-0');

  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByTestId('detail')).toBeNull();
  expect(mockCanvas.focus).toHaveBeenCalled();
});
