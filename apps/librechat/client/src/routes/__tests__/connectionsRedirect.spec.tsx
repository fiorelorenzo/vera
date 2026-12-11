import React from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import ConnectionsRedirect, { connectionsAddress } from '../ConnectionsRedirect';

const Where = () => {
  const here = useLocation();
  return <p data-testid="where">{`${here.pathname}${here.search}${here.hash}`}</p>;
};

const open = (address: string) =>
  render(
    <MemoryRouter initialEntries={[address]}>
      <Routes>
        <Route path="/connections/*" element={<ConnectionsRedirect />} />
        <Route path="/connections" element={<ConnectionsRedirect />} />
        <Route path="/settings" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );

describe('the old Connections page address (LOR-1078)', () => {
  it.each([
    ['/connections', '/settings?area=my-connections'],
    ['/connections?tab=machines', '/settings?area=my-connections&tab=machines'],
    ['/connections?tab=browsers', '/settings?area=my-connections&tab=browsers'],
    [
      '/connections?tab=machines&connect=new',
      '/settings?area=my-connections&tab=machines&connect=new',
    ],
    [
      '/connections?add=supported&step=choose&catalog=linear',
      '/settings?area=my-connections&add=supported&step=choose&catalog=linear',
    ],
    [
      '/connections?tab=repositories&github=connected',
      '/settings?area=my-connections&tab=repositories&github=connected',
    ],
  ])('opens Impostazioni, Connessioni for %s, with everything it carried', (old, now) => {
    open(old);
    expect(screen.getByTestId('where').textContent).toBe(now);
  });

  it('keeps the OAuth return (code, state), the tab, the hash and any sub-path', () => {
    open('/connections/github/callback?code=abc&state=xyz&tab=machines#step-2');
    expect(screen.getByTestId('where').textContent).toBe(
      '/settings?area=my-connections&code=abc&state=xyz&tab=machines#step-2',
    );
  });

  it('keeps a repeated parameter (a browser wizard lists its sites) in order', () => {
    expect(connectionsAddress('?add=profile&site=a.example&site=b.example')).toBe(
      '/settings?area=my-connections&add=profile&site=a.example&site=b.example',
    );
  });

  it('never lets an old address pick another area', () => {
    expect(connectionsAddress('?area=models&tab=machines')).toBe(
      '/settings?area=my-connections&tab=machines',
    );
  });
});
