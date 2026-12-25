import { Route, Routes } from 'react-router-dom';
import { request } from 'librechat-data-provider';
import { render, screen, fireEvent } from 'test/layout-test-utils';
import type { OutsideRequest } from '~/components/Outside/types';
import OutsideConsentRoute from '../OutsideConsentRoute';

jest.mock('~/hooks/AuthContext', () => ({
  AuthContextProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('~/hooks', () => ({
  useLocalize: jest.requireActual('~/hooks/useLocalize').default,
  useAuthContext: () => ({ isAuthenticated: true, logout: jest.fn() }),
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { appTitle: 'Vera' } }),
}));

const shown = (name: string): OutsideRequest => ({
  person: { id: 'u1', name: 'Ada' },
  app: { known: true, local: false, name, publisher: 'claude.ai', host: 'claude.ai' },
  allowed: true,
  reach: [],
  previousEnded: null,
  days: { options: [1, 7, 30], default: 30 },
});
const refused = (status: number) => Object.assign(new Error('refused'), { response: { status } });

const open = () => {
  window.history.pushState({}, '', '/oauth/interaction/abc');
  return render(
    <Routes>
      <Route path="/oauth/interaction/:uid" element={<OutsideConsentRoute />} />
    </Routes>,
  );
};

describe('the address an app sends the person to', () => {
  afterEach(() => jest.restoreAllMocks());

  it('says when another request has taken this one’s place', async () => {
    jest.spyOn(request, 'get').mockRejectedValue(refused(409));
    open();
    expect(await screen.findByText('Another request took this one’s place')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
  });

  it('answers with the name it showed, and shows the new one when the app says another', async () => {
    const get = jest
      .spyOn(request, 'get')
      .mockResolvedValueOnce(shown('Claude'))
      .mockResolvedValue(shown('Claude Code'));
    const post = jest.spyOn(request, 'post').mockRejectedValue(refused(409));
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Allow' }));
    expect(post).toHaveBeenCalledWith(expect.stringContaining('/abc/decision'), {
      accept: true,
      days: 30,
      confirmed: false,
      person: 'u1',
      app: 'Claude',
    });
    expect(await screen.findByText(/Claude Code asks to come into Vera/)).toBeInTheDocument();
    expect(get).toHaveBeenCalledTimes(2);
  });
});
