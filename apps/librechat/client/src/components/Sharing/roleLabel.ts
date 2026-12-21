import { PrincipalType } from 'librechat-data-provider';
import type { TPrincipal } from 'librechat-data-provider';

/**
 * What a person reads for a principal in the share dialog. A person is their name. A role is the name the tenant file gives it, which is the head's
 * own name for a declared role; the head's two built-in names are replaced: `ADMIN` by what the file calls the administrators' role, and `USER`, the
 * role of everyone in no declared role, by `everyoneElse`.
 */
export function principalLabel(
  principal: Pick<TPrincipal, 'type' | 'id' | 'name' | 'idOnTheSource'>,
  names: { adminRole?: string; everyoneElse: string },
): string | undefined {
  if (principal.type !== PrincipalType.ROLE) {
    return principal.name;
  }
  const head = principal.idOnTheSource ?? principal.id;
  if (head === 'USER') {
    return names.everyoneElse;
  }
  if (head === 'ADMIN' && names.adminRole) {
    return names.adminRole;
  }
  return principal.name;
}
