const tickets = require('../tenantScreenTickets');

describe('tenantScreenTickets', () => {
  const ada = { id: 'user-ada' };

  beforeEach(() => tickets.clear());
  afterEach(() => jest.restoreAllMocks());

  it('issues 32 random bytes, distinct each time', () => {
    const a = tickets.issue(ada, 'personal');
    const b = tickets.issue(ada, 'personal');
    expect(a.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.ticket).not.toBe(b.ticket);
    expect(a.expiresInMs).toBe(tickets.TTL_MS);
  });

  it('hands back the very user it was issued to, for its profile', () => {
    const { ticket } = tickets.issue(ada, 'personal');
    expect(tickets.consume(ticket, 'personal')).toBe(ada);
  });

  it('is single use', () => {
    const { ticket } = tickets.issue(ada, 'personal');
    expect(tickets.consume(ticket, 'personal')).toBe(ada);
    expect(tickets.consume(ticket, 'personal')).toBeNull();
    expect(tickets.size()).toBe(0);
  });

  it('refuses another profile and burns the ticket', () => {
    const { ticket } = tickets.issue(ada, 'personal');
    expect(tickets.consume(ticket, 'seaview')).toBeNull();
    expect(tickets.consume(ticket, 'personal')).toBeNull();
  });

  it('refuses a ticket after its time to live', () => {
    const now = Date.now();
    const spy = jest.spyOn(Date, 'now').mockReturnValue(now);
    const { ticket } = tickets.issue(ada, 'personal');
    spy.mockReturnValue(now + tickets.TTL_MS - 1);
    const live = tickets.issue(ada, 'personal').ticket;
    expect(tickets.consume(live, 'personal')).toBe(ada);
    spy.mockReturnValue(now + tickets.TTL_MS);
    expect(tickets.consume(ticket, 'personal')).toBeNull();
  });

  it.each([[undefined], [null], [5], [''], ['nope'], [{}]])('refuses %p', (value) => {
    expect(tickets.consume(value, 'personal')).toBeNull();
  });

  it('is bounded: expired tickets go first, then the oldest', () => {
    const now = Date.now();
    const spy = jest.spyOn(Date, 'now').mockReturnValue(now);
    const first = tickets.issue(ada, 'personal').ticket;
    for (let i = 1; i < tickets.MAX_TICKETS; i += 1) {
      tickets.issue(ada, 'personal');
    }
    expect(tickets.size()).toBe(tickets.MAX_TICKETS);

    const newest = tickets.issue(ada, 'personal').ticket;
    expect(tickets.size()).toBe(tickets.MAX_TICKETS);
    expect(tickets.consume(first, 'personal')).toBeNull();
    expect(tickets.consume(newest, 'personal')).toBe(ada);
    tickets.issue(ada, 'personal');
    expect(tickets.size()).toBe(tickets.MAX_TICKETS);
    spy.mockReturnValue(now + tickets.TTL_MS + 1);
    tickets.issue(ada, 'personal');
    expect(tickets.size()).toBe(1);
  });
});
