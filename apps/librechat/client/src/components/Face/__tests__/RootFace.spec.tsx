import React from 'react';
import { RecoilRoot } from 'recoil';
import { fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import type { TFaceConfig } from 'librechat-data-provider';
import FaceSwitch from '~/components/Nav/SettingsTabs/General/FaceSwitch';
import { RootFace, useFaceEnabled, useFaceLine } from '../index';
import store from '~/store';

let mockFace: TFaceConfig | undefined;

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { face: mockFace } }),
}));

const FACE: TFaceConfig = {
  default: 'it',
  palette: {
    fg: '#1f2328',
    bg: '#eaeef2',
    ring: '#1f2328',
    dark: { fg: '#e6edf3', bg: '#2d333b', ring: '#e6edf3' },
  },
};

const MARK = <span data-testid="mark">V</span>;

function renderFace(ui: React.ReactElement, language?: string) {
  return render(
    <RecoilRoot
      initializeState={({ set }) => {
        if (language) {
          set(store.lang, language);
        }
      }}
    >
      {ui}
    </RecoilRoot>,
  );
}

function Probe({ expression }: { expression: 'idle' | 'done' | 'working' }) {
  return (
    <p data-testid="probe" data-on={String(useFaceEnabled())}>
      {useFaceLine(expression)}
    </p>
  );
}

beforeEach(() => {
  localStorage.clear();
  mockFace = FACE;
});

describe('RootFace: the tenant switch and the person switch', () => {
  it('is the face when the tenant has it on and the person has not turned it off', () => {
    renderFace(<RootFace fallback={MARK} expression="done" />);
    expect(screen.getByTestId('face')).toHaveAttribute('data-expression', 'done');
    expect(screen.getByTestId('face').style.getPropertyValue('--face-fg')).toBe('#1f2328');
    expect(screen.queryByTestId('mark')).toBeNull();
  });

  it('is the mark when the tenant has the face off, whatever the person chose', () => {
    mockFace = undefined;
    renderFace(<RootFace fallback={MARK} />);
    expect(screen.getByTestId('mark')).toBeInTheDocument();
    expect(screen.queryByTestId('face')).toBeNull();
  });

  it('is the mark when the person has turned it off, with the tenant on', () => {
    localStorage.setItem('showFace', JSON.stringify(false));
    renderFace(<RootFace fallback={MARK} />);
    expect(screen.getByTestId('mark')).toBeInTheDocument();
    expect(screen.queryByTestId('face')).toBeNull();
  });

  it('is the mark when both are off', () => {
    mockFace = undefined;
    localStorage.setItem('showFace', JSON.stringify(false));
    renderFace(<RootFace fallback={MARK} />);
    expect(screen.getByTestId('mark')).toBeInTheDocument();
    expect(screen.queryByTestId('face')).toBeNull();
  });

  it("gives the mark back the moment the person's switch is turned off, and the face the moment it is turned on", () => {
    renderFace(
      <>
        <RootFace fallback={MARK} />
        <FaceSwitch />
      </>,
    );
    const toggle = screen.getByRole('switch', { name: 'Show the animated face' });
    expect(toggle).toBeChecked();
    expect(screen.getByTestId('face')).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(screen.queryByTestId('face')).toBeNull();
    expect(screen.getByTestId('mark')).toBeInTheDocument();
    expect(localStorage.getItem('showFace')).toBe('false');

    fireEvent.click(toggle);
    expect(screen.getByTestId('face')).toBeInTheDocument();
    expect(screen.queryByTestId('mark')).toBeNull();
  });

  it('offers the person no switch where the tenant has the face off', () => {
    mockFace = undefined;
    renderFace(<FaceSwitch />);
    expect(screen.queryByRole('switch')).toBeNull();
  });
});

describe('useFaceLine', () => {
  it("is the head's plain word when the tenant wrote none", () => {
    renderFace(<Probe expression="working" />);
    expect(screen.getByTestId('probe')).toHaveTextContent('Working on it');
  });

  it("is the tenant's own line in the person's language, else in the tenant's default language", () => {
    mockFace = {
      ...FACE,
      words: { done: { it: 'Fatto, ci ho pensato io.', en: 'Done, my pleasure.' } },
    };
    const english = renderFace(<Probe expression="done" />, 'en');
    expect(screen.getByTestId('probe')).toHaveTextContent('Done, my pleasure.');
    english.unmount();
    const french = renderFace(<Probe expression="done" />, 'fr');
    expect(screen.getByTestId('probe')).toHaveTextContent('Fatto, ci ho pensato io.');
    french.unmount();
    renderFace(<Probe expression="idle" />, 'en');
    expect(screen.getByTestId('probe')).toHaveTextContent('Ready');
  });

  it('says whether the person sees the face', () => {
    const on = renderFace(<Probe expression="idle" />);
    expect(screen.getByTestId('probe')).toHaveAttribute('data-on', 'true');
    on.unmount();
    mockFace = undefined;
    renderFace(<Probe expression="idle" />);
    expect(screen.getByTestId('probe')).toHaveAttribute('data-on', 'false');
  });
});
