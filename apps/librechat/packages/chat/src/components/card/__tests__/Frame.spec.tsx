/**
 * @jest-environment jsdom
 */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { CardButton, CardChip, CardFacts, CardFolded, CardFrame } from '..';
import { cardStateOfAsk } from '../state';

describe('CardFrame', () => {
  test('colours the hairline by state and nothing else, and arrives only when asked to', () => {
    const { rerender } = render(
      <CardFrame state="waiting" labelledBy="t" testId="card">
        <h3 id="t">{'Title'}</h3>
      </CardFrame>,
    );
    expect(screen.getByTestId('card')).toHaveAttribute('data-tone', 'waiting');
    expect(screen.getByTestId('card').parentElement?.className).not.toContain('animate-in');
    for (const [state, tone] of [
      ['working', 'waiting'],
      ['done', 'done'],
      ['declined', 'closed'],
      ['expired', 'closed'],
      ['failed', 'failed'],
    ] as const) {
      rerender(
        <CardFrame state={state} labelledBy="t" testId="card" enter>
          <h3 id="t">{'Title'}</h3>
        </CardFrame>,
      );
      expect(screen.getByTestId('card')).toHaveAttribute('data-tone', tone);
      expect(screen.getByTestId('card').parentElement).toHaveAttribute('data-state', state);
      expect(screen.getByTestId('card').parentElement?.className).toContain('animate-in');
    }
  });

  test('is named by its heading, forwards its ref and handlers, and can wear a tone that is not its state’s', () => {
    const ref = React.createRef<HTMLElement>();
    const onKeyDown = jest.fn();
    render(
      <CardFrame
        ref={ref}
        bare
        state="waiting"
        tone="closed"
        labelledBy="t"
        testId="card"
        onKeyDown={onKeyDown}
      >
        <h3 id="t">{'Title'}</h3>
      </CardFrame>,
    );
    expect(screen.getByRole('region', { name: 'Title' })).toBe(ref.current);
    expect(ref.current).toHaveAttribute('data-tone', 'closed');
    expect(ref.current?.parentElement?.hasAttribute('data-state')).toBe(false);
    fireEvent.keyDown(screen.getByRole('heading'), { key: 'Escape' });
    expect(onKeyDown).toHaveBeenCalled();
  });
});

describe('the card’s parts', () => {
  test('a loading button is busy, stays enabled and ignores a press', () => {
    const onClick = jest.fn();
    render(
      <CardButton intent="primary" loading onClick={onClick}>
        {'Send'}
      </CardButton>,
    );
    const button = screen.getByRole('button', { name: 'Send' });
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  test('a button that is not loading answers its press, and a yes and a no look different', () => {
    const onClick = jest.fn();
    render(
      <>
        <CardButton intent="approve" onClick={onClick}>
          {'Yes'}
        </CardButton>
        <CardButton intent="decline">{'No'}</CardButton>
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Yes' }).className).not.toBe(
      screen.getByRole('button', { name: 'No' }).className,
    );
  });

  test('the facts band draws every row and masks nothing it was not told to', () => {
    render(
      <CardFacts
        testId="facts"
        facts={[
          { key: 'a', label: 'To', value: 'ada@example.com' },
          { key: 'b', label: 'Key', value: '••••', masked: true },
        ]}
      />,
    );
    expect(screen.getByTestId('facts')).toHaveTextContent('Toada@example.com');
    expect(screen.getByText('••••').className).toContain('font-mono');
    expect(screen.getByText('ada@example.com').className).not.toContain('font-mono');
  });

  test('no facts draw no band', () => {
    const { container } = render(<CardFacts facts={[]} />);
    expect(container.innerHTML).toBe('');
  });

  test('a chip names its state and a folded line says the outcome and when', () => {
    render(
      <>
        <CardChip state="failed" label="Failed" />
        <CardFolded title="Send mail" state="done" outcome="Approved" stamp="Done · 10:04" />
      </>,
    );
    expect(screen.getByTestId('action-card-chip')).toHaveTextContent('Failed');
    expect(screen.getByTestId('action-card-folded')).toHaveTextContent(
      'Send mail · ApprovedDone · 10:04',
    );
  });

  test('the model’s own question reads its state from the submit status', () => {
    expect(cardStateOfAsk('idle')).toBe('waiting');
    expect(cardStateOfAsk('submitting')).toBe('working');
    expect(cardStateOfAsk('submitted')).toBe('done');
    expect(cardStateOfAsk('expired')).toBe('expired');
    expect(cardStateOfAsk('error')).toBe('failed');
  });
});
