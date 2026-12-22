/* eslint-disable i18next/no-literal-string */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CustomMenu, CustomMenuItem } from '../CustomMenu';

const setPointer = (coarse: boolean) => {
  window.matchMedia = ((query: string) => ({
    matches: query === '(pointer: coarse)' ? coarse : false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
    onchange: null,
  })) as unknown as typeof window.matchMedia;
};

const renderMenu = () =>
  render(
    <CustomMenu
      onSearch={() => undefined}
      combobox={<input id="model-search" placeholder=" " />}
      comboboxLabel="Search voices..."
      trigger={<button type="button">Pick</button>}
    >
      <CustomMenuItem value="a">Alpha</CustomMenuItem>
    </CustomMenu>,
  );

describe('CustomMenu search field focus', () => {
  it('does not take focus on a touch device, so the keyboard stays down', async () => {
    setPointer(true);
    renderMenu();
    fireEvent.click(screen.getByRole('button', { name: /pick/i }));
    const field = await screen.findByRole('combobox');
    expect(field).not.toHaveFocus();
  });

  it('takes focus with a mouse or keyboard, as before', async () => {
    setPointer(false);
    renderMenu();
    fireEvent.click(screen.getByRole('button', { name: /pick/i }));
    const field = await screen.findByRole('combobox');
    await screen.findByText('Alpha');
    await waitFor(() => expect(field).toHaveFocus());
  });
});
