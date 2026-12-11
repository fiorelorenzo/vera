import { renderHook } from '@testing-library/react';

let mockPermission: boolean | undefined;
let mockStartup: { interface?: { bookmarks?: boolean } } | undefined;

jest.mock('~/hooks', () => ({
  useHasAccess: () => mockPermission,
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup }),
}));

import useBookmarksAccess from '../useBookmarksAccess';

describe('useBookmarksAccess', () => {
  it('is true only with the permission and the interface not switching bookmarks off', () => {
    mockPermission = true;
    mockStartup = { interface: { bookmarks: true } };
    expect(renderHook(() => useBookmarksAccess()).result.current).toBe(true);
    mockStartup = { interface: {} };
    expect(renderHook(() => useBookmarksAccess()).result.current).toBe(true);
  });

  it('is false without the BOOKMARKS permission', () => {
    mockPermission = false;
    mockStartup = { interface: { bookmarks: true } };
    expect(renderHook(() => useBookmarksAccess()).result.current).toBe(false);
  });

  it('is false when the interface has bookmarks off, whatever the role holds', () => {
    mockPermission = true;
    mockStartup = { interface: { bookmarks: false } };
    expect(renderHook(() => useBookmarksAccess()).result.current).toBe(false);
  });
});
