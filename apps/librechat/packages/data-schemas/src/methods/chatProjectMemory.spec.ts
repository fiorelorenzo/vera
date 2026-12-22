import { cleanMemoryTags, projectMemoryTag } from './chatProjectMemory';

describe('the memory tags of a project', () => {
  it('names a project after itself, and after its id where the name has no Latin letter', () => {
    expect(projectMemoryTag('Ufficio Acquisti: fase 2!', 'a'.repeat(24))).toBe(
      'project:ufficio-acquisti-fase-2',
    );
    expect(projectMemoryTag('界', '0123456789abcdef01234567')).toBe('project:01234567');
  });

  it('keeps only tags', () => {
    expect(cleanMemoryTags([' Client:Acme ', 'client:acme', 'acme', 'project:api', ''])).toEqual([
      'client:acme',
      'project:api',
    ]);
  });
});
