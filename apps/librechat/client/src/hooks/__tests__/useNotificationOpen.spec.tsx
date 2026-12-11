/**
 * TENANT-ONLY (see hooks/useNotificationOpen.ts). LOR-749: what the page does when the service worker asks it to open the
 * target of a tapped push, against a fake `navigator.serviceWorker`: on the route it is on the router carries the query,
 * on another route the address is loaded, and what is not a fresh path of this app is ignored.
 */
import React from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { act, cleanup, render, screen } from '@testing-library/react';
import useNotificationOpen, {
  OPEN_ACK_TYPE,
  OPEN_MAX_AGE_MS,
  OPEN_PATH_TYPE,
  openFromMessage,
  planOpen,
  readOpenRequest,
} from '../useNotificationOpen';

const NOW = 1_000_000;
const HANDOFF = '/c/96ae1319-29da-55e5-b138-eccfa787711e?browser=personal&control=1';

describe('readOpenRequest', () => {
  it('reads the path of a fresh request', () => {
    expect(readOpenRequest({ type: OPEN_PATH_TYPE, path: HANDOFF, at: NOW - 50 }, NOW)).toBe(
      HANDOFF,
    );
    expect(readOpenRequest({ type: OPEN_PATH_TYPE, path: '/c/new?task=LOR-9' }, NOW)).toBe(
      '/c/new?task=LOR-9',
    );
  });

  it('ignores a request that is old, as a page that woke up long after the worker navigated it itself', () => {
    expect(
      readOpenRequest({ type: OPEN_PATH_TYPE, path: HANDOFF, at: NOW - OPEN_MAX_AGE_MS - 1 }, NOW),
    ).toBeNull();
    expect(
      readOpenRequest({ type: OPEN_PATH_TYPE, path: HANDOFF, at: NOW - OPEN_MAX_AGE_MS }, NOW),
    ).toBe(HANDOFF);
  });

  it('ignores anything that is not a path of this app, or not a request', () => {
    for (const path of [
      '//evil.example/x',
      'https://evil.example/x',
      'c/new',
      '/a b',
      '/a\\b',
      '/a\u0000b',
      `/c/${'x'.repeat(520)}`,
      42,
      null,
    ]) {
      expect(readOpenRequest({ type: OPEN_PATH_TYPE, path }, NOW)).toBeNull();
    }
    expect(readOpenRequest({ type: 'LC_SW_PING', path: HANDOFF }, NOW)).toBeNull();
    expect(readOpenRequest({ path: HANDOFF }, NOW)).toBeNull();
    expect(readOpenRequest(null, NOW)).toBeNull();
    expect(readOpenRequest('LC_OPEN_PATH', NOW)).toBeNull();
  });
});

describe('planOpen', () => {
  it('leaves the router to a link to the route the page is on, and loads any other', () => {
    expect(planOpen('/c/96ae1319-29da-55e5-b138-eccfa787711e', HANDOFF)).toBe('route');
    expect(planOpen('/c/new', '/c/new?browser=personal&control=1')).toBe('route');
    expect(planOpen('/c/new', HANDOFF)).toBe('load');
    expect(planOpen('/settings', '/c/new?ask=gate-1')).toBe('load');
    expect(planOpen('/c/abc', '/artifacts/vera-browser-panel')).toBe('load');
  });
});

describe('openFromMessage', () => {
  const setup = (pathname: string, data: unknown) => {
    const navigate = jest.fn();
    const load = jest.fn();
    const postMessage = jest.fn();
    const handled = openFromMessage(
      { data, source: { postMessage } },
      { pathname, navigate, load, now: () => NOW },
    );
    return { handled, navigate, load, postMessage };
  };

  it('opens the query on the route the page is on, through the router, and answers the worker', () => {
    const out = setup('/c/96ae1319-29da-55e5-b138-eccfa787711e', {
      type: OPEN_PATH_TYPE,
      path: HANDOFF,
      at: NOW,
    });
    expect(out.handled).toBe(true);
    expect(out.navigate).toHaveBeenCalledWith(HANDOFF);
    expect(out.load).not.toHaveBeenCalled();
    expect(out.postMessage).toHaveBeenCalledWith({ type: OPEN_ACK_TYPE });
  });

  it('loads the address when the page is on another route, and answers the worker', () => {
    const out = setup('/c/new', { type: OPEN_PATH_TYPE, path: HANDOFF, at: NOW });
    expect(out.load).toHaveBeenCalledWith(HANDOFF);
    expect(out.navigate).not.toHaveBeenCalled();
    expect(out.postMessage).toHaveBeenCalledWith({ type: OPEN_ACK_TYPE });
  });

  it('does nothing, and does not answer, for a message that is not a fresh request', () => {
    for (const data of [
      { type: OPEN_PATH_TYPE, path: 'https://evil.example/', at: NOW },
      { type: OPEN_PATH_TYPE, path: HANDOFF, at: NOW - 60_000 },
      { type: 'LC_SW_PING' },
    ]) {
      const out = setup('/c/new', data);
      expect(out.handled).toBe(false);
      expect(out.navigate).not.toHaveBeenCalled();
      expect(out.load).not.toHaveBeenCalled();
      expect(out.postMessage).not.toHaveBeenCalled();
    }
  });

  it('still opens the target when the message has no source to answer', () => {
    const navigate = jest.fn();
    const handled = openFromMessage(
      { data: { type: OPEN_PATH_TYPE, path: HANDOFF, at: NOW } },
      {
        pathname: '/c/96ae1319-29da-55e5-b138-eccfa787711e',
        navigate,
        load: jest.fn(),
        now: () => NOW,
      },
    );
    expect(handled).toBe(true);
    expect(navigate).toHaveBeenCalledWith(HANDOFF);
  });
});

describe('useNotificationOpen', () => {
  const container = new EventTarget();
  const original = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
  const load = jest.fn();

  function Where() {
    const location = useLocation();
    return <output data-testid="where">{`${location.pathname}${location.search}`}</output>;
  }
  function Opener() {
    useNotificationOpen(load);
    return null;
  }
  const mount = (entry: string) =>
    render(
      <MemoryRouter initialEntries={[entry]}>
        <Opener />
        <Where />
      </MemoryRouter>,
    );
  const send = (data: unknown, postMessage = jest.fn()) => {
    act(() => {
      container.dispatchEvent(
        Object.assign(new Event('message'), { data, source: { postMessage } }),
      );
    });
    return postMessage;
  };

  beforeAll(() => {
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container });
  });
  afterAll(() => {
    if (original) {
      Object.defineProperty(navigator, 'serviceWorker', original);
    } else {
      Reflect.deleteProperty(navigator, 'serviceWorker');
    }
  });
  afterEach(() => {
    cleanup();
    load.mockClear();
  });

  it('takes a tap on the route the page is on into the address, and answers', () => {
    mount('/c/96ae1319-29da-55e5-b138-eccfa787711e');
    const answered = send({ type: OPEN_PATH_TYPE, path: HANDOFF, at: Date.now() });
    expect(screen.getByTestId('where').textContent).toBe(HANDOFF);
    expect(answered).toHaveBeenCalledWith({ type: OPEN_ACK_TYPE });
    expect(load).not.toHaveBeenCalled();
  });

  it('judges the route when the message comes, not when the page mounted', () => {
    mount('/c/new');
    send({ type: OPEN_PATH_TYPE, path: '/c/new?browser=personal&control=1', at: Date.now() });
    expect(screen.getByTestId('where').textContent).toBe('/c/new?browser=personal&control=1');
    send({ type: OPEN_PATH_TYPE, path: HANDOFF, at: Date.now() });
    expect(load).toHaveBeenCalledWith(HANDOFF);
  });

  it('loads the address of a conversation other than the one on screen', () => {
    mount('/c/new');
    const answered = send({ type: OPEN_PATH_TYPE, path: HANDOFF, at: Date.now() });
    expect(load).toHaveBeenCalledWith(HANDOFF);
    expect(screen.getByTestId('where').textContent).toBe('/c/new');
    expect(answered).toHaveBeenCalledWith({ type: OPEN_ACK_TYPE });
  });

  it('stops listening when the page unmounts', () => {
    const view = mount('/c/new');
    view.unmount();
    const answered = send({ type: OPEN_PATH_TYPE, path: HANDOFF, at: Date.now() });
    expect(load).not.toHaveBeenCalled();
    expect(answered).not.toHaveBeenCalled();
  });
});
