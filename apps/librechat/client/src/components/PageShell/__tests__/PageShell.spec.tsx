/* eslint-disable i18next/no-literal-string */
import React from 'react';
import { render, screen } from '@testing-library/react';
import PageShell, { PAGE_FRAME } from '../PageShell';

let mockPhone = false;
jest.mock('@librechat/client', () => ({ useMediaQuery: () => mockPhone }));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => (
  <button type="button">sidebar</button>
));

const frameTokens = PAGE_FRAME.split(' ');
const has = (element: Element | null, tokens: string[]) =>
  tokens.every((token) => element?.className.split(' ').includes(token));

describe('PageShell', () => {
  beforeEach(() => {
    mockPhone = false;
  });

  it('puts the title and the body on one frame, so the left edge is the same on every page', () => {
    const { container } = render(
      <PageShell title="Memory">
        <p>body</p>
      </PageShell>,
    );
    const title = screen.getByRole('heading', { level: 1, name: 'Memory' });
    expect(has(title.parentElement, frameTokens)).toBe(true);
    expect(has(container.querySelector('[data-page-body]'), frameTokens)).toBe(true);
  });

  it('caps a reading body at the form width, and a wide one at the list width', () => {
    const { container, rerender } = render(
      <PageShell title="A">
        <p>body</p>
      </PageShell>,
    );
    const column = () => container.querySelector('[data-page-body]')?.firstElementChild;
    expect(column()?.className).toContain('max-w-[45rem]');
    rerender(
      <PageShell title="A" width="wide">
        <p>body</p>
      </PageShell>,
    );
    expect(column()?.className).toContain('max-w-[75rem]');
  });

  it('draws no leading control from 768px, and the sidebar button on a phone unless the page brings its own', () => {
    const { rerender } = render(
      <PageShell title="A" leading={<button type="button">back</button>}>
        <p>body</p>
      </PageShell>,
    );
    expect(screen.queryByText('sidebar')).toBeNull();
    expect(screen.queryByText('back')).toBeNull();

    mockPhone = true;
    rerender(
      <PageShell title="A">
        <p>body</p>
      </PageShell>,
    );
    expect(screen.getByText('sidebar')).toBeTruthy();

    rerender(
      <PageShell title="A" leading={<button type="button">back</button>}>
        <p>body</p>
      </PageShell>,
    );
    expect(screen.getByText('back')).toBeTruthy();
    expect(screen.queryByText('sidebar')).toBeNull();
  });

  it('keeps the meta beside the title and the actions at the far end, both in the header', () => {
    render(
      <PageShell
        title="Artifacts"
        meta={<span>3 open</span>}
        actions={<button type="button">act</button>}
      >
        <p>body</p>
      </PageShell>,
    );
    const header = screen.getByRole('banner');
    expect(header.contains(screen.getByText('3 open'))).toBe(true);
    expect(header.contains(screen.getByText('act'))).toBe(true);
  });

  it('lays a bleed body out with no padding and no cap, and pins a footer under the body', () => {
    const { container } = render(
      <PageShell title="A" bleed footer={<p>staged</p>}>
        <iframe title="frame" />
      </PageShell>,
    );
    expect(container.querySelector('[data-page-body]')).toBeNull();
    expect(screen.getByText('staged').parentElement?.className).toContain('sticky');
  });
});
