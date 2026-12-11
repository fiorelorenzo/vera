/**
 * @jest-environment jsdom
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { initEnglish } from '../../__fixtures__/i18n';
import { createMessagePartsHost } from '../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../react/host';
import EmptyText from '../EmptyText';

const dotWrapper = (container: HTMLElement) =>
  container.querySelector('.result-thinking')?.closest('div');

beforeAll(initEnglish);

describe('EmptyText', () => {
  it('names the dot for assistive technology without adding a tab stop', () => {
    render(<EmptyText />);
    const dot = screen.getByRole('img', { name: 'Thinking...' });
    expect(dot).not.toHaveAttribute('tabindex');
  });

  it('keeps the dot empty and last, which its CSS requires to draw', () => {
    const { container } = render(<EmptyText />);
    const dot = container.querySelector('.result-thinking');
    expect(dot).toBeEmptyDOMElement();
    expect(dot?.nextSibling).toBeNull();
  });

  it('keeps the dot flush with the content edge by default', () => {
    const { container } = render(<EmptyText />);
    const wrapper = dotWrapper(container);
    expect(wrapper).toHaveClass('absolute');
    expect(wrapper).not.toHaveClass('ps-1.5');
  });

  it('centers the dot on the header icon axis when it sits directly beneath one', () => {
    const { container } = render(<EmptyText underHeaderIcon />);
    const wrapper = dotWrapper(container);
    expect(wrapper).toHaveClass('absolute');
    /** Logical (inline-start) padding: the header icon sits at inline-start,
     * so the nudge must mirror with the document direction under RTL. */
    expect(wrapper).toHaveClass('ps-1.5');
  });

  describe('the host working row', () => {
    const withRow = (children: React.ReactNode) => (
      <MessagePartsHostProvider
        host={createMessagePartsHost({
          renderWorkingRow: ({ fallback }) => <div data-testid="working-row">{fallback}</div>,
        })}
      >
        {children}
      </MessagePartsHostProvider>
    );

    it('hands the dot to the host for a placeholder directly beneath the header', () => {
      render(withRow(<EmptyText underHeaderIcon />));
      expect(screen.getByTestId('working-row').querySelector('.result-thinking')).not.toBeNull();
    });

    it('keeps the dot for a placeholder anywhere else', () => {
      render(withRow(<EmptyText />));
      expect(screen.queryByTestId('working-row')).toBeNull();
      expect(screen.getByRole('img', { name: 'Thinking...' })).toBeInTheDocument();
    });
  });
});
