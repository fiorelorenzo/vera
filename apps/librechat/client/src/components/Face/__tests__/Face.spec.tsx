import React, { createRef } from 'react';
import { render, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import type { FaceRef } from '../Face';
import type * as Rig from '../rig';
import { Face } from '../Face';

const mockHandle = { update: jest.fn(), poke: jest.fn(), dispose: jest.fn() };
const mockMountFace = jest.fn<Rig.FaceHandle, Parameters<typeof Rig.mountFace>>(() => mockHandle);

jest.mock('../rig', () => ({
  mountFace: (...args: Parameters<typeof Rig.mountFace>) => mockMountFace(...args),
  depart: jest.fn(),
}));

describe('Face', () => {
  it('is decoration unless it is given a name, and then an image with that name', () => {
    const decoration = render(<Face look={{ character: 'bob' }} />);
    expect(decoration.getByTestId('face')).toHaveAttribute('aria-hidden', 'true');
    expect(decoration.queryByRole('img')).toBeNull();
    decoration.unmount();
    const named = render(<Face look={{ character: 'bob' }} label="Vera is thinking" />);
    expect(named.getByRole('img', { name: 'Vera is thinking' })).toBeInTheDocument();
  });

  it('holds its size before the drawing is loaded', () => {
    const { getByTestId } = render(<Face look={{ character: 'bob' }} size={24} />);
    expect(getByTestId('face').style.width).toBe('24px');
    expect(getByTestId('face').style.height).toBe('24px');
  });

  it('mounts once on the rig, tells it what changed, and lets it go', async () => {
    const ref = createRef<FaceRef>();
    const view = render(<Face ref={ref} look={{ character: 'bob' }} />);
    await waitFor(() => expect(mockMountFace).toHaveBeenCalledTimes(1));
    expect(mockMountFace.mock.calls[0][1]).toMatchObject({
      look: { character: 'bob' },
      faceStyle: 'flat',
      expression: 'idle',
    });
    view.rerender(<Face ref={ref} look={{ character: 'bob' }} expression="mail" />);
    expect(mockHandle.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ expression: 'mail' }),
    );
    ref.current?.poke();
    expect(mockHandle.poke).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(mockHandle.dispose).toHaveBeenCalledTimes(1);
    expect(mockMountFace).toHaveBeenCalledTimes(1);
  });
});
