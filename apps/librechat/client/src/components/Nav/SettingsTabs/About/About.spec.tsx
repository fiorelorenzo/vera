import React from 'react';
import userEvent from '@testing-library/user-event';
import { act, render, screen } from '@testing-library/react';
import type { TStartupConfig } from 'librechat-data-provider';
import About from './About';

const mockCopy = jest.fn<boolean, unknown[]>();
jest.mock('copy-to-clipboard', () => ({
  __esModule: true,
  default: (...args: unknown[]) => mockCopy(...args),
}));

const mockUseGetStartupConfig = jest.fn();
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => mockUseGetStartupConfig(),
}));

const mockUseUpdates = jest.fn();
jest.mock('~/components/TenantSettings/useUpdates', () => ({
  useUpdates: () => mockUseUpdates(),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useLocalize: () => (key: string) => key,
}));

const populatedBuildInfo: NonNullable<TStartupConfig['buildInfo']> = {
  commit: 'abcdef1234567890abcdef1234567890abcdef12',
  commitShort: 'abcdef1',
  branch: 'dev',
  buildDate: '2026-04-20T12:00:00Z',
};

beforeEach(() => {
  mockCopy.mockReset();
  mockCopy.mockReturnValue(true);
  mockUseGetStartupConfig.mockReturnValue({ data: { buildInfo: populatedBuildInfo } });
  mockUseUpdates.mockReturnValue({ data: { running: { version: '1.5.0' } } });
});

describe('About', () => {
  describe('rendering', () => {
    it('renders version, commit (short), branch, and build date when buildInfo is populated', () => {
      render(<About />);

      // The release of the installation, not the version of the stock app underneath.
      expect(screen.getByText('1.5.0')).toBeInTheDocument();
      expect(screen.getByText('abcdef1')).toBeInTheDocument();
      expect(screen.getByText('dev')).toBeInTheDocument();
      expect(screen.getByText('2026-04-20 12:00:00 UTC')).toBeInTheDocument();
    });

    it('leaves out the rows it knows nothing about instead of drawing dashes', () => {
      mockUseGetStartupConfig.mockReturnValue({ data: undefined });
      mockUseUpdates.mockReturnValue({ data: undefined });
      render(<About />);

      expect(screen.queryByText('—')).toBeNull();
      expect(screen.queryByText('com_nav_about_version')).toBeNull();
      expect(screen.queryByText('com_nav_about_commit')).toBeNull();
    });

    it('shows the raw string when buildDate is not a valid ISO', () => {
      mockUseGetStartupConfig.mockReturnValue({
        data: { buildInfo: { ...populatedBuildInfo, buildDate: 'not-a-date' } },
      });
      render(<About />);
      expect(screen.getByText('not-a-date')).toBeInTheDocument();
    });
  });

  describe('copy diagnostics', () => {
    it('writes a preformatted diagnostics blob to the clipboard on click', async () => {
      const user = userEvent.setup();
      render(<About />);

      await user.click(screen.getByRole('button', { name: /com_nav_about_diagnostics_copy/i }));

      expect(mockCopy).toHaveBeenCalledTimes(1);
      const [blob, options] = mockCopy.mock.calls[0] as [string, { format: string }];
      expect(options).toEqual({ format: 'text/plain' });
      expect(blob).toContain('Version: 1.5.0');
      expect(blob).toContain(`Commit: ${populatedBuildInfo.commit}`);
      expect(blob).toContain(`Branch: ${populatedBuildInfo.branch}`);
      expect(blob).toContain('Build date: 2026-04-20 12:00:00 UTC');
      expect(blob).toContain('User agent: ');
    });

    it('writes em-dash placeholders into the blob when buildInfo is missing', async () => {
      mockUseGetStartupConfig.mockReturnValue({ data: {} });
      const user = userEvent.setup();
      render(<About />);

      await user.click(screen.getByRole('button', { name: /com_nav_about_diagnostics_copy/i }));

      const [blob] = mockCopy.mock.calls[0] as [string];
      expect(blob).toContain('Commit: —');
      expect(blob).toContain('Branch: —');
      expect(blob).toContain('Build date: —');
    });

    it('does not flip to "Copied" when copy-to-clipboard reports failure', async () => {
      mockCopy.mockReturnValue(false);
      const user = userEvent.setup();
      render(<About />);

      await user.click(screen.getByRole('button', { name: /com_nav_about_diagnostics_copy/i }));

      expect(
        screen.getByRole('button', { name: /com_nav_about_diagnostics_copy/i }),
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /com_ui_copied/i })).not.toBeInTheDocument();
      expect(screen.getByRole('status').textContent).toBe('');
    });

    it('toggles the button label to "Copied" after click and resets after the timer', async () => {
      jest.useFakeTimers();
      try {
        const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
        render(<About />);

        await user.click(screen.getByRole('button', { name: /com_nav_about_diagnostics_copy/i }));
        expect(screen.getByRole('button', { name: /com_ui_copied/i })).toBeInTheDocument();

        act(() => {
          jest.advanceTimersByTime(2000);
        });
        expect(
          screen.getByRole('button', { name: /com_nav_about_diagnostics_copy/i }),
        ).toBeInTheDocument();
      } finally {
        jest.useRealTimers();
      }
    });

    it('clears the pending reset timer on unmount (no state update on unmounted component)', async () => {
      jest.useFakeTimers();
      const clearSpy = jest.spyOn(globalThis, 'clearTimeout');
      try {
        const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
        const { unmount } = render(<About />);
        await user.click(screen.getByRole('button', { name: /com_nav_about_diagnostics_copy/i }));
        clearSpy.mockClear();
        unmount();
        expect(clearSpy).toHaveBeenCalled();
      } finally {
        clearSpy.mockRestore();
        jest.useRealTimers();
      }
    });
  });

  describe('status live region', () => {
    it('announces the copied state via a dedicated sr-only live region', async () => {
      const user = userEvent.setup();
      render(<About />);

      const status = screen.getByRole('status');
      expect(status.textContent).toBe('');

      await user.click(screen.getByRole('button', { name: /com_nav_about_diagnostics_copy/i }));
      expect(status.textContent).toMatch(/com_ui_copied/);
    });
  });
});
