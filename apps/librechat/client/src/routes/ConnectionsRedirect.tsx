import { Navigate, useLocation } from 'react-router-dom';

/**
 * `/connections` was a page of its own until Connessioni moved into Impostazioni (LOR-1078). Every old link keeps working: a tab, a wizard's place, a
 * machine to connect, whatever the address carried comes along, to the person's Connessioni section.
 */
export function connectionsAddress(search: string, hash = ''): string {
  const kept = new URLSearchParams(search);
  kept.delete('area');
  const next = new URLSearchParams({ area: 'my-connections' });
  kept.forEach((value, name) => next.append(name, value));
  return `/settings?${next.toString()}${hash}`;
}

export default function ConnectionsRedirect() {
  const { search, hash } = useLocation();
  return <Navigate to={connectionsAddress(search, hash)} replace />;
}
