const mockListAsks = jest.fn().mockResolvedValue({
  body: { asks: [{ status: 'pending', about: { card: 'LOR-7', links: [] } }] },
});
jest.mock('~/server/services/TenantEscalationClient', () => ({
  listAsks: (...args) => mockListAsks(...args),
}));
jest.mock('~/server/services/approvalLedger', () => ({ listWaitingChats: async () => [] }));
jest.mock('~/server/services/publishedArtifacts', () => ({
  listArtifacts: async () => ({ items: [] }),
}));

const { askedRefs } = require('../asked');

it('asks the escalation service only where one is configured', async () => {
  delete process.env.TENANT_ESCALATION_ENABLED;
  expect(await askedRefs({ id: 'alice' })).toEqual([]);
  expect(mockListAsks).not.toHaveBeenCalled();
  process.env.TENANT_ESCALATION_ENABLED = 'true';
  expect(await askedRefs({ id: 'alice' })).toEqual([{ ref: 'LOR-7' }]);
  delete process.env.TENANT_ESCALATION_ENABLED;
});
