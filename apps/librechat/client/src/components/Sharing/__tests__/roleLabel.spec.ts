import { PrincipalType } from 'librechat-data-provider';
import { principalLabel } from '../roleLabel';

const names = { adminRole: 'amministrazione', everyoneElse: 'Tutti gli altri' };
const role = (id: string, name = id) => ({ type: PrincipalType.ROLE, id, idOnTheSource: id, name });

describe('principalLabel', () => {
  it('words the head’s built-in roles as the tenant does, and a declared role as its own name', () => {
    expect(principalLabel(role('USER'), names)).toBe('Tutti gli altri');
    expect(principalLabel(role('ADMIN'), names)).toBe('amministrazione');
    expect(principalLabel(role('collaboratori'), names)).toBe('collaboratori');
  });

  it('keeps ADMIN when the file names no administrators’ role, and leaves a person as they are', () => {
    expect(principalLabel(role('ADMIN'), { everyoneElse: 'Tutti gli altri' })).toBe('ADMIN');
    expect(principalLabel({ type: PrincipalType.USER, id: 'u1', name: 'Ada' }, names)).toBe('Ada');
  });
});
