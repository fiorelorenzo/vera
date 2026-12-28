/**
 * TENANT-ONLY: mentions offer no installation voice but the start one while the person's voice picker is off, and always
 * their own agents.
 */
import { renderHook } from '@testing-library/react';
import useMentions from '../useMentions';

let mockPickerOff = false;
const mockOwn = `own-${'a'.repeat(24)}`;
const mockSpecs = [
  { name: mockOwn, label: 'Ledger', preset: { endpoint: 'agents' } },
  { name: 'vera', label: 'Assistant', default: true, preset: { endpoint: 'agents' } },
  { name: 'ops', label: 'Operations', preset: { endpoint: 'agents' } },
];

jest.mock('~/data-provider', () => ({
  useModelCatalog: () => ({ data: {}, isLoading: false }),
  useGetEndpointsQuery: (options?: object) => ({ data: options ? [] : {}, isLoading: false }),
  useListAgentsQuery: () => ({ data: undefined }),
  useGetStartupConfig: () => ({
    data: {
      ...(mockPickerOff ? { voicePicker: false } : {}),
      modelSpecs: { list: mockSpecs },
    },
    isLoading: false,
  }),
}));
jest.mock('~/hooks/Assistants/useAssistantListMap', () => ({
  __esModule: true,
  default: () => ({}),
}));
jest.mock('~/hooks/Agents/specs', () => ({ __esModule: true, default: () => mockSpecs }));
jest.mock('~/hooks/Roles/useHasAccess', () => ({ __esModule: true, default: () => true }));
jest.mock('~/hooks/useCatalogWarmup', () => ({ useCatalogReady: () => true }));
jest.mock('~/Providers/AgentsMapContext', () => ({ useAgentsMapContext: () => ({}) }));
jest.mock('~/components/Endpoints', () => ({ EndpointIcon: () => null }));

const mentioned = () => {
  const { result } = renderHook(() => useMentions({ assistantMap: {}, includeAssistants: false }));
  return result.current.options
    .filter((option) => option.type === 'modelSpec')
    .map((option) => option.label);
};

beforeEach(() => {
  mockPickerOff = false;
});

it('offers every agent to mention with the voice picker on', () => {
  expect(mentioned()).toEqual(expect.arrayContaining(['Assistant', 'Ledger', 'Operations']));
});

it('with the voice picker off, offers the start one and the person’s own', () => {
  mockPickerOff = true;
  expect(mentioned().sort()).toEqual(['Assistant', 'Ledger']);
});
