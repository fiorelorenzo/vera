import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { VoiceAvatar } from '../VoiceAvatar';

jest.mock('../rig', () => {
  throw new Error('chunk not found');
});
jest.mock('../useFace', () => ({
  useVoiceLook: () => ({ look: { character: 'bob' }, faceStyle: 'flat', label: 'Vera' }),
}));

describe('a drawing that does not load', () => {
  it('leaves the page up and gives the voice its picture back', async () => {
    render(<VoiceAvatar voiceId="chat" fallback={<img alt="Vera" />} />);
    await waitFor(() => expect(screen.getByRole('img', { name: 'Vera' })).toBeInTheDocument());
    expect(screen.queryByTestId('face')).toBeNull();
  });
});
