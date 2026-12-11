import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { Agents } from 'librechat-data-provider';
import ActionCard from '../ActionCard';
import CardNote, { safeLinkHost } from '../CardNote';
import { cardForToolCall, cardState, decisionForButton } from '../model';
import type { ActionCardState } from '../model';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const it = require('~/locales/it/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string | number, string | number>) =>
      ((globalThis as { __lang?: string }).__lang === 'it' ? it : en)[key]?.replace(
        /\{\{(\w+)\}\}/g,
        (_match: string, name: string) => String(values?.[name] ?? values?.[Number(name)] ?? ''),
      ) ?? key,
  };
});

const CARD: Agents.ApprovalCard = {
  id: 'card-1',
  toolCallId: 'call-1',
  status: 'composed',
  title: 'Send the invoice mail',
  note: 'This sends **one** mail. [Policy](https://example.com/policy)',
  facts: [
    { kind: 'recipient', value: 'ada@example.com, bob@example.com' },
    { kind: 'field', name: 'password', value: '••••••', masked: true },
  ],
  buttons: [
    { id: 'b1', effect: 'approve', label: 'Send it' },
    { id: 'b2', effect: 'reply', label: 'Ask Ada first' },
    { id: 'b3', effect: 'decline', label: 'Do not send' },
  ],
  model: 'haiku',
};

const renderCard = (
  state: ActionCardState,
  extra: Partial<React.ComponentProps<typeof ActionCard>> = {},
) => {
  const onPress = jest.fn();
  render(<ActionCard card={CARD} state={state} onPress={onPress} {...extra} />);
  return onPress;
};

afterEach(() => {
  cleanup();
  (globalThis as { __lang?: string }).__lang = undefined;
});

describe('ActionCard states', () => {
  test('waiting: title, chip, the facts first, the model note, three buttons with their effect written under them and the footer', () => {
    const onPress = renderCard('waiting', { details: <p>{'raw arguments'}</p> });
    expect(screen.getByRole('heading', { name: 'Send the invoice mail' })).toBeInTheDocument();
    expect(screen.getByTestId('action-card-chip')).toHaveTextContent('Waiting for you');
    const facts = screen.getByTestId('action-card-facts');
    expect(within(facts).getByText('To')).toBeInTheDocument();
    expect(within(facts).getByText('ada@example.com, bob@example.com')).toBeInTheDocument();
    expect(within(facts).getByText('••••••')).toBeInTheDocument();
    expect(facts.compareDocumentPosition(screen.getByTestId('action-card-note'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(screen.getByTestId('action-card-effect-approve')).toHaveTextContent(
      'Lets the action run',
    );
    expect(screen.getByTestId('action-card-effect-decline')).toHaveTextContent('Stops the action');
    expect(screen.getByTestId('action-card-effect-reply')).toHaveTextContent(
      'Stops it and sends this as your reason',
    );
    expect(screen.getByTestId('action-card-footer')).toHaveTextContent('Written by haiku');
    fireEvent.click(screen.getByRole('button', { name: 'Ask Ada first' }));
    expect(onPress).toHaveBeenCalledWith(CARD.buttons[1]);
    expect(screen.queryByTestId('action-card-details')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('action-card-details-toggle'));
    expect(screen.getByTestId('action-card-details')).toHaveTextContent('raw arguments');
  });

  test('composing: the facts band and the working yes and no, the V mark where the title will be, no note and no footer yet', () => {
    const composing: Agents.ApprovalCard = {
      ...CARD,
      status: 'composing',
      title: '',
      note: '',
      buttons: [
        { id: 'b1', effect: 'approve', label: 'Approve' },
        { id: 'b2', effect: 'decline', label: 'Decline' },
      ],
    };
    const onPress = jest.fn();
    const { rerender } = render(<ActionCard card={composing} state="waiting" onPress={onPress} />);
    const heading = screen.getByTestId('action-card-composing');
    expect(heading).toHaveAttribute('aria-busy', 'true');
    expect(heading).toHaveTextContent('Preparing the question');
    expect(heading.querySelector('svg')).not.toBeNull();
    expect(within(screen.getByTestId('action-card-facts')).getByText('To')).toBeInTheDocument();
    expect(screen.queryByTestId('action-card-note')).not.toBeInTheDocument();
    expect(screen.queryByTestId('action-card-footer')).not.toBeInTheDocument();
    const yes = screen.getByRole('button', { name: 'Approve' });
    fireEvent.click(yes);
    expect(onPress).toHaveBeenCalledWith(composing.buttons[0]);

    rerender(
      <ActionCard
        card={{
          ...composing,
          status: 'composed',
          title: 'Send the invoice mail',
          note: 'One mail.',
          buttons: [
            { id: 'b1', effect: 'approve', label: 'Send it' },
            { id: 'b2', effect: 'decline', label: 'Do not send' },
          ],
        }}
        state="waiting"
        onPress={onPress}
      />,
    );
    expect(screen.queryByTestId('action-card-composing')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Send the invoice mail' })).toBeInTheDocument();
    expect(screen.getByTestId('action-card-button-approve')).toBe(yes);
    expect(yes).toHaveTextContent('Send it');
    expect(screen.getByTestId('action-card-footer')).toHaveTextContent('Written by haiku');
  });

  test('a card answered while composing folds to a line with a plain title', () => {
    render(
      <ActionCard
        card={{ ...CARD, status: 'composing', title: '', note: '' }}
        state="done"
        onPress={jest.fn()}
      />,
    );
    expect(screen.getByTestId('action-card-folded')).toHaveTextContent('Approval needed');
  });

  test('the note folds and opens again', () => {
    renderCard('waiting');
    const toggle = screen.getByText('Hide the note').closest('button')!;
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  test('working: the pressed button holds the small V mark and is busy, the others are dimmed and cannot be pressed', () => {
    const onPress = renderCard('working', { pressedId: 'b1' });
    const pressed = screen.getByTestId('action-card-button-approve');
    expect(pressed).toHaveAttribute('aria-busy', 'true');
    expect(pressed).toBeEnabled();
    expect(pressed.querySelector('[data-button-mark]')).not.toBeNull();
    for (const effect of ['reply', 'decline']) {
      expect(screen.getByTestId(`action-card-button-${effect}`)).toBeDisabled();
      expect(screen.getByTestId(`action-card-button-${effect}`)).not.toHaveAttribute('aria-busy');
    }
    fireEvent.click(pressed);
    fireEvent.click(screen.getByTestId('action-card-button-decline'));
    expect(onPress).not.toHaveBeenCalled();
  });

  test.each([
    ['done', 'Approved'],
    ['declined', 'Declined'],
    ['expired', 'Expired'],
  ] as const)(
    '%s: folds to one line with the outcome and the time, and no buttons',
    (state, outcome) => {
      renderCard(state, { decidedAt: new Date(2026, 11, 5, 14, 32) });
      const line = screen.getByTestId('action-card-folded');
      expect(line).toHaveTextContent('Send the invoice mail');
      expect(line).toHaveTextContent(outcome);
      expect(line).toHaveTextContent(/\d{1,2}.\d{2}/);
      expect(screen.queryByTestId('action-card-facts')).not.toBeInTheDocument();
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
    },
  );

  test("failed: says why, keeps the buttons so the same answer can be sent again, and never shares declined's icon", () => {
    const onPress = renderCard('failed', { failure: 'Something went wrong' });
    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong');
    expect(screen.getByTestId('action-card-chip')).toHaveTextContent('Failed');
    fireEvent.click(screen.getByTestId('action-card-button-approve'));
    expect(onPress).toHaveBeenCalledTimes(1);
    cleanup();
    renderCard('declined');
    const declinedIcon = screen
      .getByTestId('action-card-folded')
      .querySelector('svg')
      ?.getAttribute('class');
    cleanup();
    renderCard('failed');
    const failedIcon = screen
      .getByTestId('action-card-chip')
      .querySelector('svg')
      ?.getAttribute('class');
    expect(failedIcon).not.toBe(declinedIcon);
  });

  test("the words are the person's language", () => {
    (globalThis as { __lang?: string }).__lang = 'it';
    renderCard('waiting');
    expect(screen.getByTestId('action-card-chip')).toHaveTextContent('In attesa di te');
    expect(screen.getByTestId('action-card-effect-approve')).toHaveTextContent(
      "Fa partire l'azione",
    );
    expect(screen.getByTestId('action-card-footer')).toHaveTextContent('Scritta da haiku');
  });
});

describe('CardNote', () => {
  test('draws emphasis and an https link with its host, never a raw tag, an image or a script link', () => {
    const { container } = render(
      <CardNote
        text={[
          'Plain **bold** and *soft*.',
          '<script>alert(1)</script><img src="https://evil.example/x.png">',
          '![pixel](https://evil.example/p.png)',
          '[ok](https://example.com/a) [bad](javascript:alert(1)) [http](http://example.com)',
        ].join('\n\n')}
      />,
    );
    expect(container.querySelector('strong')).toHaveTextContent('bold');
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    const links = Array.from(container.querySelectorAll('a'));
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://example.com/a']);
    expect(links[0]).toHaveAttribute('rel', 'noopener noreferrer');
    expect(links[0]).toHaveAttribute('target', '_blank');
    expect(links[0]).toHaveTextContent('(example.com)');
    expect(container.textContent).toContain('bad');
  });

  test('a link is https with no credentials or it is not a link', () => {
    expect(safeLinkHost('https://example.com/x')).toBe('example.com');
    expect(safeLinkHost('https://user:pw@example.com/')).toBeNull();
    expect(safeLinkHost('//example.com')).toBeNull();
    expect(safeLinkHost('data:text/html,x')).toBeNull();
    expect(safeLinkHost(undefined)).toBeNull();
  });
});

describe('the card model', () => {
  const action = { actionId: 'a', card: CARD } as Agents.PendingAction;

  test('a card belongs to exactly the call it was composed for', () => {
    expect(cardForToolCall(action, 'call-1')).toBe(CARD);
    expect(cardForToolCall(action, 'call-2')).toBeUndefined();
    expect(cardForToolCall(null, 'call-1')).toBeUndefined();
  });

  test('a button maps to the decision of its effect, a reply carrying its label as the note', () => {
    expect(decisionForButton(CARD.buttons[0], 'call-1')).toEqual({
      tool_call_id: 'call-1',
      decision: 'approve',
    });
    expect(decisionForButton(CARD.buttons[1], 'call-1')).toEqual({
      tool_call_id: 'call-1',
      decision: 'reject',
      reason: 'Ask Ada first',
    });
    expect(decisionForButton(CARD.buttons[2], 'call-1')).toEqual({
      tool_call_id: 'call-1',
      decision: 'reject',
    });
  });

  test('the state follows the submit status and the pressed effect', () => {
    expect(cardState('idle', undefined)).toBe('waiting');
    expect(cardState('submitting', CARD.buttons[0])).toBe('working');
    expect(cardState('submitted', CARD.buttons[0])).toBe('done');
    expect(cardState('submitted', CARD.buttons[2])).toBe('declined');
    expect(cardState('submitted', CARD.buttons[1])).toBe('declined');
    expect(cardState('expired', undefined)).toBe('expired');
    expect(cardState('error', CARD.buttons[0])).toBe('failed');
  });
});
