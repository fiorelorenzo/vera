import { MAX_REMOTE_SIDE, MIN_REMOTE_WIDTH, remoteSizeFor } from '../useRemoteFit';

describe('remoteSizeFor', () => {
  it('asks for the box as it is when it is wide enough', () => {
    expect(remoteSizeFor(1440, 819)).toEqual({ width: 1440, height: 819 });
  });

  it('scales a narrow box up to a width Chrome can draw, keeping its shape', () => {
    expect(remoteSizeFor(390, 703)).toEqual({ width: MIN_REMOTE_WIDTH, height: 1442 });
  });

  it('never asks for more than the host accepts, and not at all for an empty box', () => {
    const huge = remoteSizeFor(8000, 4000);
    expect(huge).not.toBeNull();
    expect(Math.max(huge?.width ?? 0, huge?.height ?? 0)).toBeLessThanOrEqual(MAX_REMOTE_SIDE);
    expect(remoteSizeFor(0, 500)).toBeNull();
  });
});
