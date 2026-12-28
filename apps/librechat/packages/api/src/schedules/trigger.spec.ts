import {
  captureScheduleFireContext,
  exemptFromConcurrencyLimiter,
  exemptFromUserLimiter,
  isScheduleFireRequest,
  readScheduleFireContext,
} from './trigger';

function request(manual = false) {
  return {
    _isAgentTrigger: true,
    body: {
      scheduleId: 'spoofed',
      agentTrigger: {
        version: 1,
        deliveryId: 'delivery-1',
        event: {
          id: 'occurrence-1',
          type: 'schedule.occurrence',
          occurredAt: 1_725_000_000_000,
          source: { id: 'schedule-1', type: 'schedule' },
        },
        metadata: { manual, configRevision: 7 },
      },
    },
  };
}

describe('schedule trigger context', () => {
  it('projects a verified generic trigger into schedule lifecycle fields', () => {
    const req = request();

    expect(captureScheduleFireContext(req)).toEqual({
      scheduleId: 'schedule-1',
      scheduledFor: new Date(1_725_000_000_000).toISOString(),
      manual: false,
      configRevision: 7,
    });
    expect(req.body).toMatchObject({
      scheduleId: 'schedule-1',
      scheduledFor: new Date(1_725_000_000_000).toISOString(),
      scheduleConfigRevision: 7,
    });
    expect(isScheduleFireRequest(req)).toBe(true);
    expect(exemptFromUserLimiter(req)).toBe(true);
    expect(exemptFromConcurrencyLimiter(req)).toBe(true);
  });

  it('carries the schedule name as the title of the run, from the verified trigger only', () => {
    const req = request() as ReturnType<typeof request> & { _scheduleTitle?: string };
    (req.body.agentTrigger.metadata as Record<string, unknown>).scheduleName =
      '  Riepilogo mattina ';
    expect(captureScheduleFireContext(req)).toMatchObject({ title: 'Riepilogo mattina' });
    expect(req._scheduleTitle).toBe('Riepilogo mattina');

    const copied = request() as ReturnType<typeof request> & { _scheduleTitle?: string };
    (copied.body.agentTrigger.metadata as Record<string, unknown>).scheduleName = 'Forged';
    copied._isAgentTrigger = false;
    captureScheduleFireContext(copied);
    expect(copied._scheduleTitle).toBeUndefined();
  });

  it('keeps manual runs on the interactive user and concurrency limiters', () => {
    const req = request(true);
    captureScheduleFireContext(req);

    expect(exemptFromUserLimiter(req)).toBe(false);
    expect(exemptFromConcurrencyLimiter(req)).toBe(false);
  });

  it('rejects copied metadata without a verified agent-trigger identity', () => {
    const req = request();
    req._isAgentTrigger = false;

    expect(readScheduleFireContext(req)).toBeUndefined();
    expect(captureScheduleFireContext(req)).toBeUndefined();
    expect(req.body.scheduleId).toBe('spoofed');
    expect(isScheduleFireRequest(req)).toBe(false);
  });

  it.each([
    { event: { type: 'schedule.occurrence', occurredAt: 1, source: { id: 's', type: 'webhook' } } },
    {
      event: { type: 'schedule.occurrence', occurredAt: -1, source: { id: 's', type: 'schedule' } },
    },
    {
      event: { type: 'schedule.occurrence', occurredAt: 1, source: { id: 's', type: 'schedule' } },
      metadata: { manual: 'yes' },
    },
  ])('fails closed for malformed schedule trigger metadata', (agentTrigger) => {
    expect(
      readScheduleFireContext({
        _isAgentTrigger: true,
        body: { agentTrigger: { version: 1, ...agentTrigger } },
      }),
    ).toBeUndefined();
  });
});

describe('TENANT-ONLY: connectors that did not answer', () => {
  it('reads them from the verified trigger only', () => {
    const req = request() as ReturnType<typeof request> & { _scheduleUnanswered?: string[] };
    (req.body.agentTrigger.metadata as Record<string, unknown>).unanswered = ['mail', 7];
    captureScheduleFireContext(req);
    expect(req._scheduleUnanswered).toEqual(['mail']);

    req._isAgentTrigger = false;
    captureScheduleFireContext(req);
    expect(req._scheduleUnanswered).toBeUndefined();
  });
});
