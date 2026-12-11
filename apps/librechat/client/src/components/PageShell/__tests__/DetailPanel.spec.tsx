/* eslint-disable i18next/no-literal-string -- stand-ins for the parts this spec does not look at */
import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { fireEvent, render, screen } from '@testing-library/react';
import { DetailPanel } from '../DetailPanel';

let mockDocked = true;

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('@librechat/client', () => ({
  useMediaQuery: () => mockDocked,
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  Button: require('react').forwardRef(({ children, ...props }: any, ref: any) => (
    <button ref={ref} {...props}>
      {children}
    </button>
  )),
}));

describe('the side panel of a list page', () => {
  beforeEach(() => {
    mockDocked = true;
  });

  it('sits beside the list on a wide screen, named for the row that is open, and closes with its button', () => {
    const onClose = jest.fn();
    render(
      <DetailPanel label="revision-pr" onClose={onClose}>
        <p>detail</p>
      </DetailPanel>,
    );

    const panel = screen.getByRole('complementary', { name: 'revision-pr' });
    expect(panel).toHaveAttribute('data-docked', 'true');
    expect(panel).toHaveTextContent('detail');
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('takes the screen as a dialog on a phone and puts the focus on its close button', () => {
    mockDocked = false;
    render(
      <DetailPanel label="revision-pr" onClose={jest.fn()}>
        <p>detail</p>
      </DetailPanel>,
    );

    const panel = screen.getByRole('dialog', { name: 'revision-pr' });
    expect(panel).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByRole('button', { name: 'com_ui_close' })).toHaveFocus();
  });

  it('closes with Escape on either layout', () => {
    const onClose = jest.fn();
    render(
      <DetailPanel label="x" onClose={onClose}>
        <p>detail</p>
      </DetailPanel>,
    );

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('leaves the first Escape to a menu open inside it', () => {
    const onClose = jest.fn();
    render(
      <DetailPanel label="x" onClose={onClose}>
        <button type="button" aria-haspopup="menu" aria-expanded="true">
          row menu
        </button>
        <div role="menu">
          <button type="button" role="menuitem">
            remove
          </button>
        </div>
      </DetailPanel>,
    );

    screen.getByRole('menuitem', { name: 'remove' }).focus();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    screen.getByRole('button', { name: 'com_ui_close' }).focus();
    screen.getByRole('button', { name: 'row menu' }).setAttribute('aria-expanded', 'false');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
