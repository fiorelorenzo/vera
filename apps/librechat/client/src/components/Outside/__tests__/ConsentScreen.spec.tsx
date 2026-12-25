import { render, screen, fireEvent } from 'test/layout-test-utils';
import type { OutsideRequest } from '../types';
import ConsentScreen from '../ConsentScreen';

const base: OutsideRequest = {
  person: { id: 'u1', name: 'Ada' },
  app: { known: true, local: false, name: 'Claude', publisher: 'claude.ai', host: 'claude.ai' },
  allowed: true,
  reach: [{ id: 'memory', kind: 'memory', level: 'read' }],
  previousEnded: null,
  days: { options: [1, 7, 30, 90], default: 30 },
};
const unknown: OutsideRequest = {
  ...base,
  app: {
    known: false,
    local: false,
    name: 'Agenda',
    publisher: 'agenda.example',
    host: 'agenda.example',
  },
  days: { options: [1, 7, 30, 90], default: 1 },
};

const show = (request: OutsideRequest) => {
  const onDecide = jest.fn();
  render(
    <ConsentScreen
      request={request}
      product="Vera"
      busy={false}
      failed={false}
      onDecide={onDecide}
      onSwitch={jest.fn()}
    />,
  );
  return onDecide;
};
const button = (name: string) => screen.getByRole('button', { name });

describe('the request screen of an app', () => {
  it('lets a known app in with one press, for the length it starts at', () => {
    const onDecide = show(base);
    fireEvent.click(button('Allow'));
    expect(onDecide).toHaveBeenCalledWith({ accept: true, days: 30, confirmed: false });
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('keeps Allow off for an app it does not know until the person ticks, and starts at one day', () => {
    const onDecide = show(unknown);
    expect(button('Allow')).toBeDisabled();
    fireEvent.click(button('Allow'));
    expect(onDecide).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(button('Allow'));
    expect(onDecide).toHaveBeenCalledWith({ accept: true, days: 1, confirmed: true });
  });

  it('says the name an unknown program gave itself, as its own claim', () => {
    show({ ...unknown, app: { ...unknown.app, local: true, host: null } });
    expect(screen.getByText(/It calls itself “Agenda”/)).toBeInTheDocument();
  });

  it('offers a person who may not let apps in only the way back', () => {
    const onDecide = show({ person: base.person, app: base.app, allowed: false });
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
    fireEvent.click(button('Go back to the app'));
    expect(onDecide).toHaveBeenCalledWith({ accept: false });
  });
});
