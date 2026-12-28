/**
 * TENANT-ONLY. The name the installation gave its first agent, for the texts that name it: the label of the spec a new chat
 * opens on, or of the only one (the rule of `services/tenantVera.js`, `rootSpec`), and "Vera" until it is known.
 */
import type { TModelSpec } from 'librechat-data-provider';
import { useGetStartupConfig } from '~/data-provider';

export function rootSpecOf(list: TModelSpec[] | undefined): TModelSpec | undefined {
  return (
    list?.find((spec) => spec.softDefault === true) ?? (list?.length === 1 ? list[0] : undefined)
  );
}

export default function useFirstAgentName(): string {
  const list = useGetStartupConfig().data?.modelSpecs?.list;
  return rootSpecOf(list)?.label ?? 'Vera';
}
