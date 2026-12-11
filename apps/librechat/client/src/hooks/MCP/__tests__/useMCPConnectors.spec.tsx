import { act } from '@testing-library/react';
import { renderHook } from '@testing-library/react';
import { activateCatalog, resetCatalogWarmup } from '../../useCatalogWarmup';
import { useMCPConnectors, useMCPServerNames } from '../useMCPConnectors';

const mockUseMCPServersQuery = jest.fn();
jest.mock('~/data-provider', () => ({
  useMCPServersQuery: (config: unknown) => mockUseMCPServersQuery(config),
}));

describe('useMCPConnectors', () => {
  beforeEach(() => {
    resetCatalogWarmup();
    mockUseMCPServersQuery.mockReturnValue({ data: undefined });
    mockUseMCPServersQuery.mockClear();
  });

  it('keeps the servers query disabled until warmup releases the catalog', () => {
    renderHook(() => {
      useMCPConnectors();
      useMCPServerNames();
    });

    expect(mockUseMCPServersQuery).toHaveBeenCalledWith({ enabled: false });
  });

  it('enables the servers query once the catalog is active', () => {
    renderHook(() => {
      useMCPConnectors();
      useMCPServerNames();
    });
    expect(mockUseMCPServersQuery).toHaveBeenLastCalledWith({ enabled: false });

    act(() => {
      activateCatalog('mcpServers');
    });

    expect(mockUseMCPServersQuery).toHaveBeenLastCalledWith({ enabled: true });
  });

  it('names every connector by its title, else its name in words, and gives it the logo the Connections page uses', () => {
    mockUseMCPServersQuery.mockReturnValue({
      data: {
        'linear-seaview': { title: 'Linear di Seaview' },
        'team-hub': {},
        dispatch: { title: 'Incarichi' },
      },
    });
    const { result } = renderHook(() => useMCPConnectors());

    expect(result.current.get('linear-seaview')).toEqual({
      name: 'linear-seaview',
      title: 'Linear di Seaview',
      logo: { kind: 'connector', name: 'linear-seaview' },
    });
    /** No title of its own: words, never the machine name. */
    expect(result.current.get('team-hub')?.title).toBe('Team Hub');
    /** One of the installation's own tools wears the head's icon, not a fetched picture. */
    expect(result.current.get('dispatch')?.logo).toEqual({ kind: 'own', tool: 'dispatch' });
  });
});
