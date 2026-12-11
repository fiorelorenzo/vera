import React from 'react';
import { render, waitFor } from '@testing-library/react';
import ThemeColorSync from '../ThemeColorSync';

const meta = () => document.head.querySelector('meta[name="theme-color"]') as HTMLMetaElement;

describe('ThemeColorSync', () => {
  beforeEach(() => {
    document.head.innerHTML = '<meta name="theme-color" content="#171717" />';
    document.documentElement.removeAttribute('class');
    document.body.removeAttribute('style');
    document.documentElement.style.setProperty('--presentation', '255 255 255');
  });

  it('sets theme-color to the surface token and follows a theme change', async () => {
    render(<ThemeColorSync />);
    expect(meta().content).toBe('rgb(255, 255, 255)');

    document.documentElement.style.setProperty('--presentation', '23 23 23');
    document.documentElement.classList.add('dark');
    await waitFor(() => expect(meta().content).toBe('rgb(23, 23, 23)'));
  });

  it('reads what the body paints, not the darker surface token', async () => {
    document.documentElement.style.setProperty('--surface-primary', '13 13 13');
    document.documentElement.style.setProperty('--presentation', '33 33 33');
    document.body.style.backgroundColor = 'rgb(33, 33, 33)';
    render(<ThemeColorSync />);
    expect(meta().content).toBe('rgb(33, 33, 33)');
    document.body.style.backgroundColor = '';
    document.documentElement.classList.add('dark');
    await waitFor(() => expect(meta().content).toBe('rgb(33, 33, 33)'));
  });

  it('creates the meta when the page has none', () => {
    document.head.innerHTML = '';
    render(<ThemeColorSync />);
    expect(meta().content).toBe('rgb(255, 255, 255)');
  });

  it('leaves the meta alone when the token is unset', () => {
    document.documentElement.style.removeProperty('--presentation');
    render(<ThemeColorSync />);
    expect(meta().content).toBe('#171717');
  });
});
